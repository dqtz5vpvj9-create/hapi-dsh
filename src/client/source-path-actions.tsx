import { userErrorText } from './error-policy.ts'
/** Source paths must never be handed to the serving DSH Host's desktop. */
import { createElement, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleNamespaceMap, PropsRuntime, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Shortcuts, ShortcutFixedInput } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-open-in-app/client'
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-files/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WorkbenchSource } from '../workbench-types.ts'
import { isSourceDisplayId } from '../shared/source-display-id.ts'
import { isSourceSessionId } from '../remote/protocol.ts'
import { SOURCE_DOWNLOAD_PATH } from '../shared/source-upload.ts'
import { sourceFileAccess, type SourceFileClient } from './source-workspace-provider.ts'
import { errorMessage } from './controller.ts'
import type { WorkspaceTranslate } from './locales.ts'

const actionSlots = {
    'conversation.session.header.utilities': 'directory',
    'sidebar.right.tab.files.actions': 'directory',
    'sidebar.right.tab.document.actions': 'document',
    'sidebar.right.tab.document.unpreviewable': 'document',
    'deliverables.file.actions': 'delivery',
    'deliverables.review.file.actions': 'delivery',
} as const
type ActionSlot = keyof typeof actionSlots
type ActionKind = typeof actionSlots[ActionSlot]
type ActionProps = PropsRuntime<'conversation.session.header.utilities'> & { absolutePath?: string }
type ActionComponent = (props: ActionProps) => ReactNode
type DownloadApi = SourceFileClient

/** The explicit projection owns the source address, including child read views. */
export function sourcePathAddress(value: unknown): WorkbenchSource | null {
    if (!value || typeof value !== 'object'
        || !(Reflect.get(value, 'engine') === 'codex' || Reflect.get(value, 'ownership') === 'hapi-runner')) return null
    const sessionId: unknown = Reflect.get(value, 'hapiSessionId'), hubId: unknown = Reflect.get(value, 'hubId'), machineId: unknown = Reflect.get(value, 'machineId')
    if (typeof sessionId !== 'string' || !sessionId || typeof hubId !== 'string' || !hubId) return null
    return { sourceSessionId: sessionId, sourceHubId: hubId, ...(typeof machineId === 'string' && machineId ? { machineId } : {}) }
}

const SOURCE_DOWNLOAD_WINDOW_BYTES = 2 * 1024 * 1024
const SOURCE_DOWNLOAD_MAX_RETRIES = 3
const DIRECT_BROWSER_DOWNLOAD_BYTES = 128 * 1024 * 1024

export interface DownloadProgress {
    loaded: number
    total?: number
    bytesPerSecond?: number
    phase: 'connecting' | 'downloading' | 'native'
}

export function formatBytesCompact(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
    if (bytes < 1024) return `${Math.round(bytes)} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatDownloadProgress(progress: DownloadProgress, zh: boolean): string {
    if (progress.phase === 'connecting') return zh ? '准备下载…' : 'Preparing…'
    if (progress.phase === 'native') return zh ? '已交由浏览器流式下载' : 'Streaming in browser…'
    const parts: string[] = []
    if (progress.total && progress.total > 0) {
        const pct = Math.min(100, Math.round((progress.loaded / progress.total) * 100))
        parts.push(`${pct}%`)
        parts.push(`${formatBytesCompact(progress.loaded)}/${formatBytesCompact(progress.total)}`)
    } else {
        parts.push(formatBytesCompact(progress.loaded))
    }
    if (progress.bytesPerSecond && progress.bytesPerSecond > 0) {
        parts.push(`${formatBytesCompact(progress.bytesPerSecond)}/s`)
    }
    return parts.join(' · ')
}

function isTooLargeDownloadError(error: unknown): boolean {
    if (error && typeof error === 'object' && 'code' in error && Reflect.get(error, 'code') === 'workspace-file/too-large') return true
    const msg = error instanceof Error ? error.message : String(error)
    return /workspace-file\/too-large|full-file cap|too large/i.test(msg)
}

function isRetryableDownloadError(error: unknown): boolean {
    if (error instanceof DOMException && error.name === 'AbortError') return false
    if (error && typeof error === 'object' && 'name' in error && Reflect.get(error, 'name') === 'AbortError') return false
    const code = error && typeof error === 'object' && 'code' in error ? String(Reflect.get(error, 'code')) : ''
    if (/not-found|not-allowed|denied|too-large|unsupported|invalid|changed/i.test(code)) return false
    const msg = error instanceof Error ? error.message : String(error)
    return !/not-found|not-allowed|denied|too-large|unsupported|invalid|changed|another source session/i.test(msg)
}

async function readChunkWithRetry(
    read: () => ReturnType<Awaited<ReturnType<SourceFileClient['resolve']>>['services']['files']['readBytes']>,
    signal: AbortSignal,
) {
    for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        try {
            return await read()
        } catch (error) {
            signal.throwIfAborted()
            if (isTooLargeDownloadError(error) || !isRetryableDownloadError(error) || attempt >= SOURCE_DOWNLOAD_MAX_RETRIES) throw error
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, 300 * (attempt + 1))
                const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
                signal.addEventListener('abort', onAbort, { once: true })
            })
        }
    }
}

/** Download the exact source's authenticated binary result; streams raw HTTP binary when
 * supported by the source Host (fast, zero Base64 overhead, live progress), and falls back to
 * ranged `readBytes` chunks with retry on older Runners. Files above 128 MiB hand off directly
 * to the browser's native streaming download manager to avoid tab memory pressure. */
export async function downloadSourceFile(client: SourceFileClient, sessionId: string, path: string,
    signal: AbortSignal = new AbortController().signal,
    onProgress?: (progress: DownloadProgress) => void, expectedHostId?: string): Promise<{ blob?: Blob; nativeUrl?: string; fileName: string }> {
    onProgress?.({ loaded: 0, phase: 'connecting' })
    const context = await client.resolve(sessionId, signal); signal.throwIfAborted()
    if (context.owner.binding.target.sessionId !== sessionId || expectedHostId !== undefined && context.owner.binding.target.hostId !== expectedHostId) throw new Error('The download belongs to another source session.')
    const access = sourceFileAccess(context.owner, signal)
    const fallbackName = path.split(/[\\/]/).at(-1) || 'download'

    // Fast path: raw binary HTTP streaming endpoint (no Base64/JSON inflation, real-time progress)
    if (context.transport?.fetch) {
        const query = new URLSearchParams({ sessionId, path })
        const url = `${SOURCE_DOWNLOAD_PATH}?${query}`
        let response: Response | undefined
        try {
            response = await context.transport.fetch(url, { method: 'GET', signal, cache: 'no-store', credentials: 'same-origin' })
        } catch {
            signal.throwIfAborted()
            response = undefined
        }
        if (response) {
            if (response.ok) {
                const rawLen = response.headers.get('content-length')
                const total = rawLen !== null && rawLen.trim() !== '' && Number.isFinite(Number(rawLen)) ? Number(rawLen) : undefined
                const headerName = response.headers.get('x-hapi-file-name')
                let fileName = fallbackName
                if (headerName) {
                    try { fileName = decodeURIComponent(headerName) || fallbackName } catch { fileName = fallbackName }
                }
                if (total !== undefined && total > DIRECT_BROWSER_DOWNLOAD_BYTES && response.url) {
                    void response.body?.cancel().catch(() => {})
                    onProgress?.({ loaded: 0, total, phase: 'native' })
                    return { nativeUrl: response.url, fileName }
                }
                if (response.body) {
                    const reader = response.body.getReader()
                    const parts: BlobPart[] = []
                    let loaded = 0
                    const startedAt = performance.now()
                    let lastReportAt = 0
                    const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}) }
                    signal.addEventListener('abort', onAbort, { once: true })
                    try {
                        for (;;) {
                            signal.throwIfAborted()
                            const next = await reader.read()
                            if (next.done) break
                            const chunk = next.value
                            if (chunk && chunk.byteLength > 0) {
                                parts.push(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength))
                                loaded += chunk.byteLength
                                const now = performance.now()
                                if (now - lastReportAt >= 80 || (total && loaded >= total)) {
                                    lastReportAt = now
                                    const elapsedSec = Math.max(0.05, (now - startedAt) / 1000)
                                    onProgress?.({ loaded, ...(total !== undefined ? { total } : {}), bytesPerSecond: loaded / elapsedSec, phase: 'downloading' })
                                }
                            }
                        }
                    } finally {
                        signal.removeEventListener('abort', onAbort)
                        reader.releaseLock()
                    }
                    signal.throwIfAborted()
                    const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000)
                    onProgress?.({ loaded, ...(total !== undefined ? { total } : { total: loaded }), bytesPerSecond: loaded / elapsedSec, phase: 'downloading' })
                    return { blob: new Blob(parts, { type: 'application/octet-stream' }), fileName }
                }
            } else if (response.status !== 404 && response.status !== 405 && response.status !== 501) {
                const errText = await response.text().catch(() => '')
                let message = `Download failed (HTTP ${response.status})`
                try {
                    const parsed = JSON.parse(errText) as { error?: string }
                    if (parsed?.error) message = parsed.error
                } catch { if (errText.trim()) message = errText.trim() }
                throw new Error(message)
            }
        }
    }

    // Fallback path for older Runners or mocked transports: stat + readBytes / chunked readBytes with progress
    let totalBytes: number | undefined
    try {
        const st = await context.services.files.stat(path, access)
        if (typeof st.bytes === 'number' && Number.isFinite(st.bytes)) totalBytes = st.bytes
    } catch { signal.throwIfAborted() }
    const startedAt = performance.now()
    const reportFallback = (loaded: number): void => {
        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000)
        onProgress?.({ loaded, ...(totalBytes !== undefined ? { total: totalBytes } : {}), bytesPerSecond: loaded / elapsedSec, phase: 'downloading' })
    }
    const parts: BlobPart[] = []
    let offset = 0
    let expectedVersion: string | undefined
    let resolvedPath = path
    let chunked = totalBytes !== undefined && totalBytes > SOURCE_DOWNLOAD_WINDOW_BYTES
    if (!chunked) {
        try {
            const first = await readChunkWithRetry(() => context.services.files.readBytes(path, {}, access), signal)
            signal.throwIfAborted()
            if (first.absolutePath) resolvedPath = first.absolutePath
            if (first.version) expectedVersion = first.version
            const slice = new Uint8Array(first.data)
            if (slice.byteLength > 0) {
                parts.push(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength))
                offset += slice.byteLength
                reportFallback(offset)
            }
            if (first.eof !== false) {
                return { blob: new Blob(parts, { type: 'application/octet-stream' }), fileName: resolvedPath.split(/[\\/]/).at(-1) || 'download' }
            }
            chunked = true
        } catch (error) {
            signal.throwIfAborted()
            if (!isTooLargeDownloadError(error)) throw error
            chunked = true
        }
    }
    if (chunked) {
        while (true) {
            signal.throwIfAborted()
            const chunk = await readChunkWithRetry(
                () => context.services.files.readBytes(path, { range: { offset, length: SOURCE_DOWNLOAD_WINDOW_BYTES } }, access),
                signal,
            )
            signal.throwIfAborted()
            if (chunk.absolutePath) resolvedPath = chunk.absolutePath
            if (chunk.version) {
                if (expectedVersion && chunk.version !== expectedVersion) {
                    throw new Error('The file changed while downloading. Please try again.')
                }
                expectedVersion ??= chunk.version
            }
            const slice = new Uint8Array(chunk.data)
            if (slice.byteLength > 0) {
                parts.push(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength))
                offset += slice.byteLength
                reportFallback(offset)
            }
            if (chunk.eof || slice.byteLength === 0) break
        }
    }
    return {
        blob: new Blob(parts, { type: 'application/octet-stream' }),
        fileName: resolvedPath.split(/[\\/]/).at(-1) || 'download',
    }
}

type DownloadRequest = (signal: AbortSignal, progress: (next: DownloadProgress) => void) => ReturnType<typeof downloadSourceFile>

export function SourceDownload(props: { sessionId: string; path: string; language: string } & (
    | { client: DownloadApi; t: WorkspaceTranslate }
    | { request: DownloadRequest; label: string; ready?: { href: string; name: string } }
)) {
    const { language, path, sessionId } = props
    const source = 'client' in props ? props.client : props.request
    const label = 'label' in props ? props.label : undefined
    const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null)
    const [progress, setProgress] = useState<DownloadProgress | null>(null)
    const active = useRef<AbortController | null>(null)
    const zh = language.startsWith('zh')
    useEffect(() => {
        active.current = null; setBusy(false); setError(null); setProgress(null)
        return () => { active.current?.abort(); active.current = null }
    }, [source, path, sessionId])
    const download = async (): Promise<void> => {
        if (active.current) return
        const abort = new AbortController(); active.current = abort; setBusy(true); setError(null); setProgress({ loaded: 0, phase: 'connecting' })
        try {
            const report = (next: DownloadProgress) => { if (!abort.signal.aborted) setProgress(next) }
            const result = await ('request' in props ? props.request(abort.signal, report)
                : downloadSourceFile(props.client, sessionId, path, abort.signal, report))
            abort.signal.throwIfAborted()
            const link = document.createElement('a')
            if (result.nativeUrl) {
                link.href = result.nativeUrl; link.download = result.fileName; link.rel = 'noopener'; link.click()
            } else if (result.blob) {
                const url = URL.createObjectURL(result.blob)
                link.href = url; link.download = result.fileName; link.click()
                setTimeout(() => { URL.revokeObjectURL(url) }, 30_000)
            }
        } catch (error) { if (!abort.signal.aborted) setError(errorMessage(error)) }
        finally { if (active.current === abort) { active.current = null; if (!abort.signal.aborted) { setBusy(false); setProgress(null) } } }
    }
    const cancel = (): void => {
        active.current?.abort()
        active.current = null
        setBusy(false)
        setProgress(null)
    }
    if (!busy && 'ready' in props && props.ready) return <a href={props.ready.href} download={props.ready.name}>{label}</a>
    return <span className="hapi-source-download" style={{ display: 'inline-flex', flexWrap: 'wrap', maxWidth: '100%', alignItems: 'center', gap: 6, flexShrink: 0 }}><Button type="button" variant="toolbar" size="sm" disabled={busy}
        aria-label={'t' in props ? props.t(busy ? 'sourceDownloading' : 'sourceDownload') : label}
        title={'t' in props ? props.t('sourcePathHelp') : label}
        style={{ flexShrink: 0, width: label ? 'auto' : 32, height: 32, padding: 6, display: 'inline-flex', gap: 5, alignItems: 'center' }} onClick={() => { void download() }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M8 1v9m-3-3 3 3 3-3M2 10v4h12v-4"/></svg>
        {label}
    </Button>
        {busy && progress && <span className="hapi-download-progress" role="status" aria-live="polite" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary, #666)', whiteSpace: 'nowrap' }}>
            <span>{formatDownloadProgress(progress, zh)}</span>
            <button type="button" onClick={cancel} aria-label={zh ? '取消下载' : 'Cancel download'} title={zh ? '取消下载' : 'Cancel download'} style={{ border: '1px solid var(--dsw-alias-border-secondary, #8884)', borderRadius: 4, background: 'transparent', color: 'inherit', fontSize: 11, padding: '1px 5px', cursor: 'pointer', lineHeight: 1.4 }}>{zh ? '取消' : 'Cancel'}</button>
        </span>}
        {error && <span className="hapi-error" role="alert">{userErrorText(error, language)}</span>}</span>
}

/** Ordinary local and federated DSH retain their official opener and injected face. */
export function guardedPathAction(Official: ComponentType<ActionProps>, kind: ActionKind, client: DownloadApi, t: WorkspaceTranslate, language = () => globalThis.document?.documentElement.lang || 'en'): ActionComponent {
    return function SourceAwarePathAction(props) {
        if (!isSourceSessionId(props.sessionId)) return isSourceDisplayId(props.sessionId) ? null : createElement(Official, props)
        return kind === 'document' && props.absolutePath
            ? <SourceDownload client={client} sessionId={props.sessionId} path={props.absolutePath} t={t} language={language()}/>
            : null
    }
}

export function sourceOpenShortcutMatches(shortcuts: Pick<Shortcuts, 'catalog' | 'config'>, input: ShortcutFixedInput): boolean {
    if (input.type === 'reset') return false
    const { gesture, context } = input
    if (gesture.composing || gesture.defaultPrevented || context.modal !== null || context.region === 'terminal'
        || shortcuts.config.getSnapshot().status === 'loading') return false
    const command = shortcuts.catalog.getSnapshot().find(row => row.id === 'workspace.openLocal'), binding = command?.binding
    if (!binding || command.issue !== null || command.conflicts.length) return false
    const codes = binding.secondCode ? [binding.code, binding.secondCode].sort() : [binding.code]
    const pressed = gesture.secondCode ? [gesture.code, gesture.secondCode].sort() : [gesture.code]
    return codes.length === pressed.length && codes.every((code, index) => code === pressed[index])
        && (['control', 'alt', 'shift', 'meta'] as const).every(modifier => gesture[modifier] === binding.modifiers.includes(modifier))
}

/** Public list-cell shadowing, automatically following official plugin reloads. */
export function installSourcePathActions(ctx: Context, api: DownloadApi): () => void {
    const disposers: Array<() => void> = []
    for (const name of Object.keys(actionSlots) as ActionSlot[]) {
        disposers.push(ctx.slots.inject(name, () => {
            let original: StoredEntry | undefined, wrapped: ActionComponent | undefined, remove: (() => void) | undefined
            let updating = false
            const update = (): void => {
                if (updating) return
                const entry = ctx.slots.entries(name).find(candidate => candidate.options.id === 'open-in-app' && candidate.component !== wrapped)
                if (entry === original) return
                updating = true
                try {
                    remove?.(); remove = undefined; original = entry
                    // The pinned opening controls own no subtree or private store.
                    // A replacement with a different contract remains its owner's.
                    if (!entry || entry.children || entry.store) return
                    wrapped = guardedPathAction(entry.component as ComponentType<ActionProps>, actionSlots[name], api, ctx.locale.bind('hapiWorkspace'), () => ctx.locale.getSnapshot().active)
                    const inject = entry.inject as ((sessionId: SessionId) => Record<string, unknown>) | undefined
                    remove = ctx.slots.register({ name, id: 'open-in-app', order: entry.options.order ?? 0, priority: (entry.options.priority ?? 0) - 1,
                        ...(entry.locale ? { locale: entry.locale as keyof LocaleNamespaceMap } : {}),
                        inject: (sessionId: SessionId) => inject?.(sessionId) ?? {},
                    }, wrapped)
                } finally { updating = false }
            }
            const unsubscribe = ctx.slots.subscribe(name, update)
            update()
            return () => { unsubscribe(); remove?.() }
        }))
    }
    // The pinned Web shortcut selects the retained mainView, not a path-bearing
    // event. Consume only its real configured gesture while that view is source-owned.
    const shortcutsScope = ctx.inject(['shortcuts'], owner => owner.shortcuts.observeFixedInput(input => {
        if (input.type === 'reset' || !sourceOpenShortcutMatches(owner.shortcuts, input) || ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return
        const sessions = ctx.sessions as unknown as ISessions
        const selected = Object.values(sessions.list.getSnapshot().byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
        if (selected && (isSourceSessionId(selected.id) || isSourceDisplayId(selected.id))) input.consume()
    }))
    disposers.push(() => { void shortcutsScope.dispose() })
    return () => { for (const dispose of disposers.reverse()) dispose() }
}
