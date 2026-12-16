import { parseCanonicalWorkspaceSession } from '../../shared/session-resource-id.ts'
import { browserWorkspaceLanguage } from '../locales.ts'
/** Human-readable diagnostics chip and drawer with collapsible technical details.
 *
 * User-facing surface shows natural-language summaries and hides routine startup
 * timings behind a collapsed section; internal protocol fields stay inside
 * collapsed <details> blocks and Copy All / Host JSONL traces.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { diagnosticsBuildContext, type DiagnosticEntry, type DiagnosticsCore, type DiagnosticsSnapshot } from './state.ts'
import { causalTraceRuntime, type FlagScreenshotInput } from './causal-runtime.ts'

interface UiText {
  chip: string; title: string; issueTitle(count: number): string; copy: string; copied: string; copyFailed: string
  clear: string; cleared: string; close: string; healthyEmpty: string
  flag: string; flagHint: string; techDetails: string; buildDetails: string; perfSummary(count: number): string
  flagged(reference: string): string; flagPending(reference: string): string; flagQueued(reference: string): string
}

function subscribePageLanguage(listener: () => void): () => void {
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  return () => observer.disconnect()
}

const text = (language: string): UiText => language.toLowerCase().startsWith('zh')
  ? { chip: '诊断', title: '诊断', issueTitle: count => `诊断 · ${count} 项异常`, copy: '复制全部', copied: '已复制完整诊断报告', copyFailed: '复制失败，请手动选择文本复制',
      clear: '清空', cleared: '已清空诊断记录', close: '关闭', healthyEmpty: '当前运行正常，暂无异常记录。',
      flag: '标记异常', flagHint: '遇到界面问题可点「标记异常」或按 Alt+Shift+F，最近 30 秒操作会自动保存供排查。',
      techDetails: '技术详情', buildDetails: '版本与构建信息', perfSummary: count => `查看页面与窗格加载耗时（${count} 项正常记录）`,
      flagged: reference => `已记录问题（${reference}）`,
      flagPending: reference => `已记录问题（${reference}），正在同步`,
      flagQueued: reference => `已记录问题（${reference}），连接恢复后自动同步` }
  : { chip: 'Diagnostics', title: 'Diagnostics', issueTitle: count => `Diagnostics · ${count} ${count === 1 ? 'issue' : 'issues'}`, copy: 'Copy all', copied: 'Copied full diagnostics report', copyFailed: 'Copy failed; select the text manually',
      clear: 'Clear', cleared: 'Cleared diagnostics', close: 'Close', healthyEmpty: 'Everything looks normal; no issues recorded.',
      flag: 'Flag issue', flagHint: 'Click "Flag issue" or press Alt+Shift+F when something looks wrong; the last 30s of actions are saved automatically.',
      techDetails: 'Technical details', buildDetails: 'Version & build info', perfSummary: count => `Page & pane load timings (${count} normal)`,
      flagged: reference => `Issue recorded (${reference})`,
      flagPending: reference => `Issue recorded (${reference}), syncing`,
      flagQueued: reference => `Issue recorded (${reference}), will sync when online` }

const styles = {
  inlineSlot: 'display:inline-flex;align-items:center;flex:none',
  inlineChip: {
    height: '28px', padding: '0 10px', borderRadius: 'var(--dsw-radius-sm, 6px)',
    border: '1px solid var(--dsw-alias-border-l2, #8885)',
    background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #fff))',
    color: 'var(--dsw-alias-label-secondary, #555)', font: 'inherit', fontSize: '12px', fontWeight: 500,
    lineHeight: '26px', whiteSpace: 'nowrap', cursor: 'pointer', flex: 'none',
    display: 'inline-flex', alignItems: 'center', gap: '4px',
  },
  floatingChip: {
    position: 'fixed', left: '12px', bottom: '56px', zIndex: 2147483000, border: '1px solid var(--dsw-alias-border-l2, #8885)',
    background: 'var(--dsw-alias-bg-base, #fff)', color: 'var(--dsw-alias-label-secondary, #555)', borderRadius: '999px',
    padding: '3px 10px', font: 'inherit', fontSize: '12px', fontWeight: 500, lineHeight: '18px', cursor: 'pointer',
    boxShadow: '0 2px 8px #00000014', pointerEvents: 'auto',
  },
  panel: {
    position: 'fixed', left: '12px', bottom: '56px', zIndex: 2147483001, width: 'min(640px, calc(100vw - 24px))',
    maxHeight: 'min(72vh, 580px)', display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px',
    border: '1px solid var(--dsw-alias-border-l2, #8884)', borderRadius: '12px', background: 'var(--dsw-alias-bg-base, #fff)',
    color: 'var(--dsw-alias-label-primary, #222)', boxShadow: '0 8px 28px #0003', font: 'inherit', fontSize: '13px',
    pointerEvents: 'auto',
  },
  header: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
  title: { marginRight: 'auto', fontWeight: 600, fontSize: '14px' },
  button: {
    font: 'inherit', fontSize: '12px', lineHeight: '20px', padding: '2px 9px', cursor: 'pointer', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2, #8884)', background: 'transparent', color: 'inherit',
  },
  primaryButton: {
    font: 'inherit', fontSize: '12px', fontWeight: 500, lineHeight: '20px', padding: '2px 10px', cursor: 'pointer', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2, #8886)', background: 'var(--dsw-alias-bg-layer-2, #f5f5f7)', color: 'inherit',
  },
  hint: { color: 'var(--dsw-alias-label-tertiary, #777)', margin: 0, fontSize: '12px', lineHeight: '18px' },
  statusBanner: {
    color: 'var(--dsw-alias-label-primary, #222)', background: 'var(--dsw-alias-bg-layer-2, #f5f5f7)',
    borderRadius: '6px', padding: '6px 8px', margin: 0, fontSize: '12px', lineHeight: '18px',
  },
  body: { overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', minHeight: 0 },
  empty: { color: 'var(--dsw-alias-label-secondary, #666)', margin: '4px 0', fontSize: '13px' },
  list: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '6px' },
  entry: {
    border: '1px solid var(--dsw-alias-border-l1, #8883)', borderRadius: '8px', padding: '8px 10px',
    display: 'flex', flexDirection: 'column', gap: '4px', wordBreak: 'break-word',
  },
  line: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' },
  summaryTitle: { fontWeight: 500, fontSize: '13px', color: 'var(--dsw-alias-label-primary, #222)', flex: '1 1 auto' },
  duration: { color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: '12px', fontVariantNumeric: 'tabular-nums', flex: 'none' },
  time: { color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: '11px', fontVariantNumeric: 'tabular-nums', flex: 'none' },
  detailMessage: { color: 'var(--dsw-alias-label-secondary, #555)', margin: 0, fontSize: '12px', lineHeight: '18px', whiteSpace: 'pre-wrap' },
  fold: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #888)' },
  foldSummary: { cursor: 'pointer', userSelect: 'none', lineHeight: '18px' },
  facts: {
    color: 'var(--dsw-alias-label-tertiary, #777)', fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
    whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '4px 0 0', fontSize: '11px', lineHeight: '16px',
  },
} as const

function isRoutinePerformance(entry: DiagnosticEntry): boolean {
  return entry.source === 'performance'
    && (entry.outcome === undefined || entry.outcome === 'ready' || entry.outcome === 'warm' || entry.outcome === 'cold')
}

function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

/** Preserve opaque session labels when older diagnostics contain an invalid address. */
function humanSession(sessionId: string | undefined, zh: boolean): string | undefined {
  if (!sessionId) return undefined
  try {
    const { source } = parseCanonicalWorkspaceSession(sessionId)
    if (source) return sourceSessionLabel(source.engine, source.nativeId, zh)
  } catch { /* Malformed diagnostic identifiers keep their original display label. */ }
  return sessionId.length > 24 ? `${sessionId.slice(0, 16)}…` : sessionId
}

function humanTarget(raw: string | undefined, zh: boolean): string {
  if (!raw || raw === 'diagnostics:flag') return zh ? '手动标记' : 'manual flag'
  if (raw === 'document:keyboard' || raw === 'dialog:keyboard') return zh ? '快捷键操作' : 'keyboard shortcut'
  const quoted = /"([^"]+)"/.exec(raw)?.[1]?.trim()
  const shortLabel = quoted && quoted.length > 28 ? `${quoted.slice(0, 28)}…` : quoted
  if (raw.startsWith('button')) return shortLabel ? (zh ? `「${shortLabel}」按钮` : `"${shortLabel}" button`) : (zh ? '按钮' : 'button')
  if (raw.startsWith('a ') || raw === 'a') return shortLabel ? (zh ? `「${shortLabel}」链接` : `"${shortLabel}" link`) : (zh ? '链接' : 'link')
  if (raw.startsWith('select')) return shortLabel ? (zh ? `「${shortLabel}」下拉框` : `"${shortLabel}" selector`) : (zh ? '下拉框' : 'selector')
  if (shortLabel) return zh ? `「${shortLabel}」` : `"${shortLabel}"`
  return raw.length > 36 ? `${raw.slice(0, 36)}…` : raw
}

function humanMethod(method: string | undefined, zh: boolean): string {
  if (!method) return zh ? '后台请求' : 'request'
  const map: Record<string, [string, string]> = {
    'hhpi/read': ['Read conversation', '读取会话内容'],
    'hhpi/catalog': ['Refresh agent list', '刷新机器与 Agent 列表'],
    'hhpi/create': ['Create conversation', '新建会话'],
    'hhpi/operate': ['Send conversation action', '发送会话指令'],
    'hhpi/nativeCall': ['Call agent capability', '调用 Agent 扩展功能'],
    'hhpi/changes': ['Sync conversation updates', '同步会话增量'],
    'hapi/workspacePut': ['Save workspace layout', '保存工作区布局'],
    'hapi/catalog': ['Load workspace catalog', '加载工作区目录'],
    'host.catalog': ['Workspace catalog ready', '主机会话目录加载完成'],
    'host.resources': ['Page resources loaded', '页面静态资源加载完成'],
    'host.graph': ['Plugin graph initialized', '前端插件初始化完成'],
    'host.ui': ['Main interface mounted', '主界面渲染完成'],
    'host.bundle.loaded': ['Feature module loaded', '功能模块按需加载完成'],
    'pane.reference.ready': ['Conversation connected', '会话连接就绪'],
    'pane.content.mounted': ['Messages rendered', '消息列表渲染完成'],
    'pane.composer.mounted': ['Composer ready', '输入框就绪'],
    'pane.incomplete': ['Pane switched before finish', '窗格在加载完成前已切换或关闭'],
  }
  const hit = map[method]
  if (hit) return hit[zh ? 1 : 0]
  return method
}

function describeEntryForUser(entry: DiagnosticEntry, zh: boolean): { title: string; detail?: string | undefined } {
  const session = humanSession(entry.identity?.sessionId, zh)
  const target = humanTarget(entry.target, zh)
  const method = humanMethod(entry.method, zh)
  if (entry.event === 'pane.opening') {
    return { title: method, ...(session ? { detail: session } : {}) }
  }
  if (entry.event === 'causal.trace') {
    let title: string
    switch (entry.outcome) {
      case 'user_flagged': title = zh ? '已手动标记界面异常' : 'Issue flagged manually'; break
      case 'dead_click': title = zh ? `点击${target}后界面无响应` : `No UI response after clicking ${target}`; break
      case 'degraded_ui': title = zh ? `操作${target}后出现异常或不可用提示` : `Warning or unavailable state after ${target}`; break
      case 'rpc_rejected': title = zh ? `操作${target}时请求失败（${method}）` : `Request failed on ${target} (${method})`; break
      case 'stalled_pending': title = zh ? `操作${target}等待超过 5 秒仍未完成` : `${target} stayed pending for over 5s`; break
      case 'frustration_abort': title = zh ? `在${target}上发生连续点击或快速取消` : `Repeated clicks or quick cancel on ${target}`; break
      default: title = zh ? `交互完成：${target}` : `Interaction completed: ${target}`
    }
    const detail = [entry.message, session].filter(Boolean).join(' · ') || undefined
    return { title, ...(detail ? { detail } : {}) }
  }
  if (entry.event === 'remote.timeout') return { title: zh ? `请求超时：${method}` : `Request timed out: ${method}`, detail: entry.message ?? session }
  if (entry.event === 'remote.aborted') return { title: zh ? `请求已取消：${method}` : `Request cancelled: ${method}`, detail: session }
  if (entry.event === 'remote.rejected' || entry.event === 'remote.failed') {
    return { title: zh ? `请求失败：${method}` : `Request failed: ${method}`, detail: entry.message ?? session }
  }
  if (entry.event === 'connection.changed') {
    const conn = entry.connection === 'connected' ? (zh ? '已恢复连接' : 'Connected')
      : entry.connection === 'reconnecting' ? (zh ? '正在重新连接…' : 'Reconnecting…')
        : (zh ? '连接已断开' : 'Disconnected')
    return { title: zh ? `网络状态：${conn}` : `Connection: ${conn}`, detail: entry.message ?? session }
  }
  if (entry.event === 'console.error' || entry.event === 'window.error' || entry.event === 'window.unhandledrejection') {
    return { title: zh ? '页面运行异常' : 'Page runtime error', detail: entry.message ?? entry.errorName }
  }
  if (entry.event === 'console.warn') {
    return { title: zh ? '页面运行警告' : 'Page warning', detail: entry.message ?? entry.errorName }
  }
  if (entry.event === 'state.drift') {
    const fld = entry.target ?? 'state'
    return {
      title: zh ? `检测到异常状态漂移（${fld}）` : `Unexpected state drift detected (${fld})`,
      detail: [entry.message, session].filter(Boolean).join(' · ') || undefined,
    }
  }
  if (entry.event === 'source.error') return { title: zh ? 'Agent 会话返回错误' : 'Agent session error', detail: entry.message ?? session }
  return { title: zh ? '其他诊断记录' : 'Diagnostic event', detail: entry.message ?? session }
}

const SETTINGS_ROW_EXCLUDED = '.hapi-workspace, .hapi-pane, [data-composer-card], [role="dialog"], [hidden], [inert], [aria-hidden="true"]'
const SETTINGS_OBSERVER_IGNORED = '.hapi-workspace, .hapi-pane, [data-composer-card], [role="dialog"], [data-hapi-diagnostics-root], [data-hapi-diagnostics-drawer]'

function isExpandedSettingsRow(row: HTMLElement, view: Window | null, viewportHeight: number): boolean {
  if (!row.isConnected || row.closest(SETTINGS_ROW_EXCLUDED)) return false
  const computed = view?.getComputedStyle(row)
  if (computed && (computed.visibility === 'hidden' || computed.display !== 'flex' || computed.flexDirection.startsWith('column'))) return false
  const rect = row.getBoundingClientRect()
  return rect.width >= 60 && rect.right > 40 && rect.height >= 24 && rect.height <= 80 && rect.left >= -4 && rect.left <= 64
    && (viewportHeight <= 0 || rect.bottom >= viewportHeight - 120)
}

function findExpandedSettingsRow(doc: Document, current?: HTMLElement | null): HTMLElement | null {
  const view = doc.defaultView
  const viewportHeight = view?.innerHeight ?? 0
  if (current && isExpandedSettingsRow(current, view, viewportHeight)) {
    return current
  }
  // The RC2 account menu and the standalone Settings dialog share this slot.
  for (const launcher of doc.querySelectorAll('[data-slot="sidebar.settings"] [data-slot="settings.launcher"]')) {
    const row = launcher.parentElement
    if (row && isExpandedSettingsRow(row, view, viewportHeight)) return row
  }
  return null
}

function isIgnoredSettingsEventTarget(target: EventTarget | Node | null): boolean {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
  return Boolean(el?.closest?.(SETTINGS_OBSERVER_IGNORED))
}

function useSettingsFooterSlot(): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const slotRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    let observedRow: HTMLElement | null = null
    let debounceTimer: number | undefined
    const scheduleSync = (): void => {
      if (debounceTimer !== undefined) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined
        sync()
      }, 150)
    }
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : undefined
    function sync(): void {
      const row = findExpandedSettingsRow(document, observedRow)
      if (row !== observedRow) {
        if (observedRow) resizeObserver?.unobserve(observedRow)
        observedRow = row
        if (row) resizeObserver?.observe(row)
      }
      if (!row) {
        if (slotRef.current?.isConnected) slotRef.current.remove()
        setSlot(current => current === null ? null : null)
        return
      }
      let host = slotRef.current
      if (!host) {
        host = document.createElement('span')
        host.setAttribute('data-hapi-diagnostics-slot', '')
        host.setAttribute('data-hapi-diagnostics-root', '')
        host.style.cssText = styles.inlineSlot
        slotRef.current = host
      }
      if (host.parentElement !== row) row.append(host)
      setSlot(current => current === host ? current : host)
    }
    sync()
    const mutationObserver = new MutationObserver(records => {
      if (records.every(record => isIgnoredSettingsEventTarget(record.target))) return
      scheduleSync()
    })
    mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'data-sidebar-collapsed', 'data-state', 'aria-hidden'] })
    const onShellTransition = (event: Event): void => {
      if (isIgnoredSettingsEventTarget(event.target)) return
      scheduleSync()
    }
    window.addEventListener('resize', scheduleSync)
    document.addEventListener('transitionend', onShellTransition, true)
    document.addEventListener('animationend', onShellTransition, true)
    return () => {
      if (debounceTimer !== undefined) window.clearTimeout(debounceTimer)
      mutationObserver.disconnect()
      resizeObserver?.disconnect()
      window.removeEventListener('resize', scheduleSync)
      document.removeEventListener('transitionend', onShellTransition, true)
      document.removeEventListener('animationend', onShellTransition, true)
      slotRef.current?.remove()
      slotRef.current = null
    }
  }, [])
  return slot
}

function entryFacts(entry: DiagnosticEntry): string[] {
  const identity = entry.identity
  return [
    `source=${entry.source}`, `event=${entry.event}`,
    entry.method && `method=${entry.method}`, entry.route && `route=${entry.route}`,
    entry.target && `target=${entry.target}`, entry.message && `message=${entry.message}`,
    entry.status === undefined ? '' : `status=${entry.status}`, entry.code && `code=${entry.code}`,
    entry.requestId && `requestId=${entry.requestId}`, entry.outcome && `outcome=${entry.outcome}`,
    entry.durationMs === undefined ? '' : `durationMs=${entry.durationMs}`,
    entry.timeout ? 'timeout' : '', entry.aborted ? 'aborted' : '',
    entry.retryAfterMs === undefined ? '' : `retryAfterMs=${entry.retryAfterMs}`,
    entry.connection && `connection=${entry.connection}`,
    entry.direction && `direction=${entry.direction}`, entry.beforeAt === undefined ? '' : `beforeAt=${entry.beforeAt}`,
    entry.beforeSeq === undefined ? '' : `beforeSeq=${entry.beforeSeq}`, entry.epoch === undefined ? '' : `epoch=${entry.epoch}`,
    entry.reset === undefined ? '' : `reset=${entry.reset}`, entry.hasMore === undefined ? '' : `hasMore=${entry.hasMore}`,
    entry.errorName && `errorName=${entry.errorName}`,
    identity?.hubId && `hub=${identity.hubId}`, identity?.sessionId && `session=${identity.sessionId}`,
    identity?.hapiSessionId && `sourceId=${identity.hapiSessionId}`, identity?.machineId && `machine=${identity.machineId}`,
    identity?.engine && `engine=${identity.engine}`,
  ].filter((value): value is string => Boolean(value))
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true }
  } catch { /* fall back below */ }
  try {
    const area = document.createElement('textarea')
    area.value = value; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0'
    document.body.append(area); area.select()
    const copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    area.remove()
    return copied
  } catch { return false }
}

function EntryCard({ entry, language, zh, techLabel }: { entry: DiagnosticEntry; language: string; zh: boolean; techLabel: string }) {
  const { title, detail } = describeEntryForUser(entry, zh)
  const duration = formatDuration(entry.durationMs)
  return <li style={styles.entry} data-hapi-diagnostics-entry={entry.event}>
    <div style={styles.line}>
      <span style={styles.time}>{new Date(entry.time).toLocaleTimeString(language)}</span>
      <span style={styles.summaryTitle}>{title}</span>
      {duration && <span style={styles.duration}>{duration}</span>}
    </div>
    {detail && <p style={styles.detailMessage}>{detail}</p>}
    <details style={styles.fold}>
      <summary style={styles.foldSummary}>{techLabel}</summary>
      <p style={styles.facts}>{entryFacts(entry).join(' · ') || '—'}</p>
    </details>
  </li>
}

export function DiagnosticsOverlay({ core, ctx }: { core: DiagnosticsCore; ctx?: Pick<Context, 'locale'> | undefined }) {
  const snapshot: DiagnosticsSnapshot = useSyncExternalStore(core.subscribe, core.getSnapshot)
  const language = useSyncExternalStore(
    useCallback(listener => ctx ? ctx.locale.subscribe(listener) : subscribePageLanguage(listener), [ctx]),
    () => ctx?.locale.getSnapshot().active || document.documentElement.lang || browserWorkspaceLanguage())
  const zh = language.toLowerCase().startsWith('zh')
  const labels = text(language)
  const [status, setStatus] = useState<string | null>(null)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [note, setNote] = useState('')
  const [shots, setShots] = useState<Array<FlagScreenshotInput & { previewUrl: string }>>([])
  const [capturedScene, setCapturedScene] = useState('')
  const statusTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestFlag = useRef<string | null>(null), mounted = useRef(true)
  useEffect(() => {
    const runtime = causalTraceRuntime()
    if (!runtime) return
    return runtime.onFlagShortcut(() => {
      setCapturedScene(runtime.captureSceneSnapshot())
      setFeedbackOpen(true)
      core.openDrawer(true)
    })
  }, [core])
  useEffect(() => {
    mounted.current = true; return () => { mounted.current = false; if (statusTimer.current) clearTimeout(statusTimer.current); latestFlag.current = null }
  }, [])
  useEffect(() => {
    if (!snapshot.drawerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        core.openDrawer(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [core, snapshot.drawerOpen])
  const flash = useCallback((message: string) => {
    if (!mounted.current) return
    setStatus(message); if (statusTimer.current) clearTimeout(statusTimer.current)
    statusTimer.current = setTimeout(() => { if (mounted.current) setStatus(null) }, 3000)
  }, [])
  const build = diagnosticsBuildContext().join('\n')
  const copy = (): void => { void copyText(core.format()).then(ok => { if (mounted.current) flash(ok ? labels.copied : labels.copyFailed) }) }
  const clear = (): void => { core.clear(); flash(labels.cleared) }
  const appendImageFile = useCallback((file: File) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return
    const reader = new FileReader()
    reader.onload = () => {
      if (!mounted.current) return
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      const comma = dataUrl.indexOf(',')
      if (comma < 0) return
      const dataBase64 = dataUrl.slice(comma + 1)
      if (!dataBase64 || dataBase64.length > 4 * 1024 * 1024) return
      setShots(prev => prev.length >= 4 ? prev : [...prev, {
        mimeType: file.type as FlagScreenshotInput['mimeType'],
        dataBase64,
        ...(file.name ? { name: file.name.slice(0, 120) } : {}),
        previewUrl: dataUrl,
      }])
    }
    reader.readAsDataURL(file)
  }, [])
  const onPasteImage = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items
    if (!items) return
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) {
          event.preventDefault()
          appendImageFile(file)
        }
      }
    }
  }, [appendImageFile])
  const submitFlag = (withFeedback: boolean): void => {
    const runtime = causalTraceRuntime()
    if (!runtime) return
    const scene = capturedScene || runtime.captureSceneSnapshot()
    const reference = runtime.flagRecent(withFeedback ? {
      noteCode: 'user_feedback',
      ...(note.trim() ? { userNote: note.trim() } : {}),
      ...(scene ? { sceneSnapshot: scene } : {}),
      ...(shots.length ? { screenshots: shots.map(({ mimeType, dataBase64, name }) => ({ mimeType, dataBase64, ...(name ? { name } : {}) })) } : {}),
    } : 'overlay_button')
    latestFlag.current = reference
    void copyText(reference)
    if (withFeedback) {
      setNote('')
      setShots([])
      setCapturedScene('')
      setFeedbackOpen(false)
    }
    if (statusTimer.current) clearTimeout(statusTimer.current)
    setStatus(labels.flagPending(reference))
    void runtime.flagWritten(reference).then(written => {
      if (mounted.current && latestFlag.current === reference) flash(written ? labels.flagged(reference) : labels.flagQueued(reference))
    }).catch(() => { if (mounted.current && latestFlag.current === reference) flash(labels.flagQueued(reference)) })
  }
  const flag = (): void => submitFlag(false)
  const openFeedback = (): void => {
    const runtime = causalTraceRuntime()
    if (!feedbackOpen && runtime) setCapturedScene(runtime.captureSceneSnapshot())
    setFeedbackOpen(prev => !prev)
  }
  const footerSlot = useSettingsFooterSlot()
  // Routine transient connection.changed entries that already recovered to 'connected'
  // (such as mobile/tab background-to-foreground switches) stay in history for inspection
  // when opened, without inflating the active error badge count.
  const latestConnBySession = new Map<string, string>()
  for (const e of snapshot.entries) {
    if (e.event === 'connection.changed' && e.connection) {
      latestConnBySession.set(e.identity?.sessionId ?? '__global__', e.connection)
    }
  }
  const issues = snapshot.entries.filter(entry => {
    if (isRoutinePerformance(entry)) return false
    if (entry.event === 'connection.changed') {
      const latest = latestConnBySession.get(entry.identity?.sessionId ?? '__global__')
      if (latest === 'connected') return false
    }
    return true
  })
  const perfEntries = snapshot.entries.filter(isRoutinePerformance)
  const issueCount = issues.length
  const chipText = issueCount > 0 ? `${labels.chip} ${issueCount}` : labels.chip
  const chipLabel = issueCount > 0 ? labels.issueTitle(issueCount) : labels.chip
  const chipButton = <button type="button" style={footerSlot ? styles.inlineChip : styles.floatingChip} data-hapi-diagnostics-chip="" data-floating={!footerSlot}
    aria-label={chipLabel} aria-haspopup="dialog" aria-expanded={snapshot.drawerOpen} title={chipLabel}
    onClick={() => core.openDrawer(!snapshot.drawerOpen)}>{chipText}</button>
  const chipNode = footerSlot ? createPortal(chipButton, footerSlot) : (!snapshot.drawerOpen ? chipButton : null)
  if (!snapshot.drawerOpen) return chipNode
  return <>
    {chipNode}
    <section style={styles.panel} role="dialog" aria-label={labels.title} data-hapi-diagnostics-drawer="" data-hapi-diagnostics-count={issueCount}>
      <header style={styles.header}>
        <strong style={styles.title}>{issueCount > 0 ? labels.issueTitle(issueCount) : labels.title}</strong>
        <button type="button" style={styles.primaryButton} onClick={flag} data-hapi-diagnostics-flag="">{labels.flag}</button>
        <button type="button" style={styles.button} onClick={openFeedback} data-hapi-diagnostics-feedback-toggle="">{zh ? '附说明/截图' : 'Add note'}</button>
        <button type="button" style={styles.button} onClick={copy} data-hapi-diagnostics-copy="">{labels.copy}</button>
        <button type="button" style={styles.button} onClick={clear} data-hapi-diagnostics-clear="">{labels.clear}</button>
        <button type="button" style={styles.button} onClick={() => core.openDrawer(false)} data-hapi-diagnostics-close="">{labels.close}</button>
      </header>
      <p style={styles.hint}>{labels.flagHint}</p>
      {feedbackOpen && <div data-hapi-diagnostics-feedback="" style={{ padding: '8px 12px', borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <textarea
          rows={3}
          value={note}
          onChange={event => setNote(event.currentTarget.value)}
          onPaste={onPasteImage}
          placeholder={zh ? '描述刚才遇到的问题（支持 Ctrl+V 直接粘贴截图）…' : 'Describe what went wrong (Ctrl+V to paste screenshots)…'}
          style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit', padding: '6px 8px', font: 'inherit' }}
        />
        {shots.length > 0 && <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {shots.map((shot, idx) => <div key={idx} style={{ position: 'relative' }}>
            <img src={shot.previewUrl} alt={shot.name ?? `screenshot-${idx + 1}`} style={{ width: '64px', height: '64px', objectFit: 'cover', borderRadius: '4px', border: '1px solid rgba(128,128,128,.35)' }}/>
            <button type="button" aria-label={zh ? '移除截图' : 'Remove screenshot'} onClick={() => setShots(prev => prev.filter((_, i) => i !== idx))}
              style={{ position: 'absolute', top: '-4px', right: '-4px', width: '18px', height: '18px', borderRadius: '999px', border: 0, background: '#333', color: '#fff', cursor: 'pointer', fontSize: '11px', lineHeight: 1 }}>×</button>
          </div>)}
        </div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <label style={{ ...styles.button, display: 'inline-flex', alignItems: 'center' }}>
            {zh ? '选择截图' : 'Attach image'}
            <input type="file" accept="image/png,image/jpeg,image/webp" multiple style={{ display: 'none' }}
              onChange={event => { for (const file of event.currentTarget.files ?? []) appendImageFile(file); event.currentTarget.value = '' }}/>
          </label>
          <span style={{ fontSize: '11px', opacity: 0.72, marginRight: 'auto' }}>{zh ? '已自动记录当前会话与窗格现场' : 'Current session scene captured'}</span>
          <button type="button" style={styles.primaryButton} onClick={() => submitFlag(true)} data-hapi-diagnostics-feedback-submit="">{zh ? '提交反馈' : 'Submit feedback'}</button>
        </div>
      </div>}
      {status && <p style={styles.statusBanner} role="status">{status}</p>}
      <div style={styles.body}>
        {issueCount === 0
          ? <p style={styles.empty}>{labels.healthyEmpty}</p>
          : <ul style={styles.list}>{[...issues].reverse().map(entry =>
              <EntryCard key={entry.id} entry={entry} language={language} zh={zh} techLabel={labels.techDetails}/>)}</ul>}
        {perfEntries.length > 0 && <details style={styles.fold}>
          <summary style={styles.foldSummary}>{labels.perfSummary(perfEntries.length)}</summary>
          <ul style={{ ...styles.list, marginTop: '6px' }}>{[...perfEntries].reverse().map(entry =>
            <EntryCard key={entry.id} entry={entry} language={language} zh={zh} techLabel={labels.techDetails}/>)}</ul>
        </details>}
        <details style={styles.fold}>
          <summary style={styles.foldSummary}>{labels.buildDetails}</summary>
          <p style={styles.facts}>{build}</p>
        </details>
      </div>
    </section>
  </>
}

const OVERLAY_KEY = Symbol.for('hapi-dsh.diagnostics.overlay')

/** Page-global overlay: only the first pane graph mounts it, others just feed the buffer. */
export function mountDiagnosticsOverlay(core: DiagnosticsCore, ctx?: Pick<Context, 'locale'>): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  const target = window as unknown as Record<symbol, unknown>
  if (target[OVERLAY_KEY]) return () => {}
  const host = document.createElement('div')
  host.setAttribute('data-hapi-diagnostics-root', '')
  host.style.cssText = 'position:fixed;inset:0 auto auto 0;width:0;height:0;overflow:visible;pointer-events:none'
  document.body.append(host)
  const root = createRoot(host)
  target[OVERLAY_KEY] = root
  root.render(<DiagnosticsOverlay core={core} ctx={ctx} />)
  return () => {
    // Diagnostics belongs to the page lifetime, not to one pane graph.
  }
}

function sourceSessionLabel(engine: string, nativeId: string, zh: boolean): string {
  const label = engine.charAt(0).toUpperCase() + engine.slice(1), tail = nativeId.slice(0, 8)
  return zh ? `${label} 会话 (${tail})` : `${label} session (${tail})`
}
