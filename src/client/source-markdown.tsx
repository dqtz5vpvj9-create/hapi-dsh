import { useSharedWorkspacePane } from './surface/pane-context.tsx'
import { userErrorText } from './error-policy.ts'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-file-drag/client'
/** DSH's Markdown renderer, with paths resolved by the exact source workspace owner. */
import { createElement, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button, MarkdownDelegateProvider, MarkdownText, type MarkdownLabels, type FileDragActions } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { parseFileAddress, fileAddressFor, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { LocaleNamespaceMap, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isSourceSessionId } from '../remote/protocol.ts'
import { normalizeMarkdownFileLinks, sourceDocumentPath } from './source-document-path.ts'
import { sourceFileAccess, type SourceFileClient, type SourceFileContext } from './source-workspace-provider.ts'
import { readWorkspaceArtifactBytes } from './artifact-content.ts'

// Hold an incomplete display equation until the streaming block has both delimiters.
export function streamingMarkdown(text: string, complete: boolean): string {
    if (complete || !text.includes('$$')) return text
    let fence = '', offset = 0, opening = -1
    for (const line of text.split('\n')) {
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
        if (marker && !fence) fence = marker[1]!
        else if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = ''
        else if (!fence) {
            for (const match of line.matchAll(/\\.|\x60+[^\x60]*?\x60+|\$\$/g)) {
                if (match[0] === '$$') opening = opening < 0 ? offset + match.index : -1
            }
        }
        offset += line.length + 1
    }
    return opening < 0 ? text : text.slice(0, opening)
}

const markdownStyles = `
:is(.hhpi-markdown,.hapi-conversation-native) .md-code-block{min-width:0;max-width:100%}
:is(.hhpi-markdown,.hapi-conversation-native) .md-code-block [data-code-block-content]{max-width:100%;overflow-x:auto}
:is(.hhpi-markdown,.hapi-conversation-native) .md-code-block>div:first-child:has(button){position:sticky;inset-inline-start:0;max-width:100%}
:is(.hhpi-markdown,.hapi-conversation-native) .md-code-block [data-code-block-banner] button{position:sticky;inset-inline-end:8px}
:is(.hhpi-markdown,.hapi-conversation-native) :is(.mermaid-error,[data-mermaid-error],.mermaid [role=alert]){color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-bg-base) 94%,var(--dsw-alias-label-primary))}
:is(.hhpi-markdown,.hapi-conversation-native) svg .error-text{fill:var(--dsw-alias-label-primary)!important}
`

export function sourceMarkdownLabels(language: string): MarkdownLabels {
    const zh = language.startsWith('zh')
    return { code: { copyLabel: zh ? '复制' : 'Copy', copiedLabel: zh ? '已复制' : 'Copied',
        toolbarLabels: { codeLabel: zh ? '代码' : 'Code', wrapLabel: zh ? '自动换行' : 'Wrap lines', unwrapLabel: zh ? '取消换行' : 'Unwrap lines' } },
    footnotes: zh ? '脚注' : 'Footnotes' }
}

export function SourceMarkdown({ text, complete, context, documentPath, language, openFile, fileDrag }: {
    text: string; complete: boolean; context: SourceFileContext; documentPath?: string; language: string; fileDrag: FileDragActions; openFile(path: string, line?: number): void
}) {
    const labels = useMemo(() => sourceMarkdownLabels(language), [language]), zh = language.startsWith('zh')
    const [, changed] = useState(0), [retry, setRetry] = useState(0)
    const normalizedText = useMemo(() => normalizeMarkdownFileLinks(streamingMarkdown(text, complete)), [text, complete])
    // The published Markdown API resolves image URLs synchronously. Collect its
    // requested paths during rendering, then read through SourceFiles after commit.
    const images = useMemo(() => ({ stop: new AbortController(), requested: new Set<string>(), loading: new Set<string>(), urls: new Map<string, string>(), failures: new Map<string, string>() }), [context, documentPath])
    const pathImages = useMemo(() => ({ resolve: (value: string) => {
        const path = sourceDocumentPath(value, documentPath)
        if (path === undefined) return undefined
        images.requested.add(path)
        return images.urls.get(path)
    } }), [images, images.urls.size])
    useEffect(() => {
        images.stop = new AbortController()
        return () => {
            images.stop.abort()
            images.loading.clear()
            for (const url of images.urls.values()) URL.revokeObjectURL(url)
            images.urls.clear()
        }
    }, [images])
    useEffect(() => {
        const pending = [...images.requested].filter(path => !images.loading.has(path) && !images.urls.has(path) && !images.failures.has(path))
        if (!pending.length) return
        const signal = images.stop.signal
        const concurrency = 3
        let cursor = 0
        const worker = async (): Promise<void> => {
            while (!signal.aborted && cursor < pending.length) {
                const path = pending[cursor++]!
                if (images.loading.has(path) || images.urls.has(path) || images.failures.has(path)) continue
                images.loading.add(path)
                const resource = { target: context.owner.binding.target, document: { kind: 'file' as const, path } }
                try {
                    const metadata = await context.services.documents.open(resource.document, sourceFileAccess(context.owner, signal))
                    signal.throwIfAborted()
                    if (!/^image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/iu.test(metadata.mimeType)) {
                        throw new Error('This source dependency is not an image.')
                    }
                    const bytes = await readWorkspaceArtifactBytes({ resource, metadata, context }, signal)
                    signal.throwIfAborted()
                    images.urls.set(path, URL.createObjectURL(new Blob([bytes], { type: metadata.mimeType })))
                } catch (error) {
                    if (!signal.aborted) images.failures.set(path, String(error))
                } finally {
                    if (!signal.aborted) {
                        images.loading.delete(path)
                        changed(value => value + 1)
                    }
                }
            }
        }
        for (let i = 0; i < Math.min(concurrency, pending.length); i++) void worker()
    }, [normalizedText, complete, context, images, retry])
    const navigate = (value: string, options?: { line?: number }): void => {
        const path = sourceDocumentPath(value, documentPath)
        if (path !== undefined) openFile(path, options?.line)
    }
    return <div className="hhpi-markdown"><MarkdownDelegateProvider openFile={navigate} fileImages={{ fileDrag, resolve: pathImages.resolve,
        resourceAddress: path => fileAddressFor(context.owner.binding.target.sessionId, context.owner.binding.root, sourceDocumentPath(path, documentPath) ?? path),
        labels: { dialog: zh ? '图片' : 'Image', close: zh ? '关闭' : 'Close', open: zh ? '打开图片' : 'Open image', loading: zh ? '正在读取图片…' : 'Loading image…', failed: zh ? '图片读取失败' : 'Image could not be loaded' },
    }}><MarkdownText text={normalizedText} streaming={!complete} labels={labels} pathImages={pathImages}/></MarkdownDelegateProvider>
        {!!images.failures.size && <p role="alert">{[...images.failures].map(([path, error]) => `${path}: ${userErrorText(error, language)}`).join('\n')} <Button size="sm" variant="ghost" type="button" onClick={() => { images.failures.clear(); setRetry(value => value + 1) }}>{zh ? '重新加载图片' : 'Reload images'}</Button></p>}</div>
}

export function installSourceMarkdown(ctx: Context, client: SourceFileClient = ctx.sourceFiles): () => void {
    const style = document.createElement('style')
    style.textContent = markdownStyles
    document.head.append(style)
    const resolvedContexts = new Map<string, { context: SourceFileContext; scope: string; release: () => void }>()
    const clearResolved = (sessionId: string): void => {
        const cached = resolvedContexts.get(sessionId)
        if (!cached) return
        resolvedContexts.delete(sessionId)
        cached.release()
    }
    const readCachedContext = (sessionId: string): SourceFileContext | undefined => {
        const cached = resolvedContexts.get(sessionId)
        if (!cached) return undefined
        try {
            const access = ctx.hhpiSessions.captureWorkspaceAccess(sessionId)
            access.assertCurrent()
            if (!access.signal.aborted && access.scope === cached.scope) return cached.context
        } catch { /* invalidate stale or revoked scope */ }
        clearResolved(sessionId)
        return undefined
    }
    const dispose = ctx.slots.inject('sidebar.right.tab.document', () => {
        const key = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown'
        let original: StoredEntry | undefined, wrapped: ComponentType<DocumentPreviewProps> | undefined, remove: (() => void) | undefined
        let changing = false
        const update = (): void => {
            if (changing) return
            const entry = ctx.slots.entries('sidebar.right.tab.document').find(value => value.options.key === key && value.component !== wrapped)
            if (entry === original) return
            changing = true
            try {
                remove?.(); remove = undefined; original = entry
                if (!entry || entry.store || entry.children) return
                const Official = entry.component as ComponentType<DocumentPreviewProps>
                const BoundMarkdown = (props: DocumentPreviewProps) => {
                    const pane = useSharedWorkspacePane()
                    const metadata = props.useResource<'file'>(props.resourceAddress).value
                    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
                    const [context, setContext] = useState<SourceFileContext | undefined>(() => readCachedContext(props.sessionId))
                    const [error, setError] = useState('')
                    useEffect(() => {
                        const stop = new AbortController()
                        const cached = readCachedContext(props.sessionId)
                        if (cached) {
                            setContext(cached)
                            setError('')
                            let release = () => {}
                            try {
                                const access = ctx.hhpiSessions.captureWorkspaceAccess(props.sessionId)
                                access.assertCurrent(); access.signal.throwIfAborted()
                                const revoke = () => { clearResolved(props.sessionId); setContext(undefined); setError('The account or permissions changed. Reopen this document.') }
                                access.signal.addEventListener('abort', revoke, { once: true })
                                release = () => access.signal.removeEventListener('abort', revoke)
                            } catch (failure) {
                                clearResolved(props.sessionId); setContext(undefined); setError(String(failure))
                            }
                            return () => { stop.abort(); release() }
                        }
                        setContext(undefined); setError('')
                        let release = () => {}
                        void client.resolve(props.sessionId, stop.signal).then(value => {
                            if (stop.signal.aborted) return
                            const access = ctx.hhpiSessions.captureWorkspaceAccess(props.sessionId)
                            access.assertCurrent(); access.signal.throwIfAborted()
                            if (access.scope !== value.owner.scope) throw new Error('The document account changed. Reopen its original reference.')
                            const cacheRevoke = () => clearResolved(props.sessionId)
                            access.signal.addEventListener('abort', cacheRevoke, { once: true })
                            clearResolved(props.sessionId)
                            resolvedContexts.set(props.sessionId, {
                                context: value,
                                scope: access.scope,
                                release: () => access.signal.removeEventListener('abort', cacheRevoke),
                            })
                            const revoke = () => { clearResolved(props.sessionId); setContext(undefined); setError('The account or permissions changed. Reopen this document.') }
                            access.signal.addEventListener('abort', revoke, { once: true }); release = () => access.signal.removeEventListener('abort', revoke)
                            setContext(value)
                        }).catch(failure => { if (!stop.signal.aborted) setError(String(failure)) })
                        return () => { stop.abort(); release() }
                    }, [props.sessionId])
                    const file = parseFileAddress(props.resourceAddress)
                    const ready = Boolean(
                        !error
                        && context
                        && context.owner.binding.target.sessionId === props.sessionId
                        && file
                        && (file.scope !== 'session' || file.sessionId === props.sessionId)
                        && props.content.kind === 'text',
                    )
                    // Re-sync DocumentPreview's scrollport once the real Markdown body is mounted so
                    // switching between rightbar tabs restores saved scrollTop instead of clamping to 0.
                    useLayoutEffect(() => {
                        if (ready) props.scrollportRef?.(null)
                    }, [ready, props.resourceAddress, props.scrollportRef])
                    if (error) return <p role="alert">{userErrorText(error, language)}</p>
                    if (!context) return <p role="status">{language.startsWith('zh') ? '正在读取文档…' : 'Loading document…'}</p>
                    if (context.owner.binding.target.sessionId !== props.sessionId || !file || (file.scope === 'session' && file.sessionId !== props.sessionId)) return <p role="alert">{language.startsWith('zh') ? '无法打开该文档：所属会话与当前窗格不一致。' : 'This document belongs to a different session. Open it in that session.'}</p>
                    if (props.content.kind !== 'text') return null
                    return <div className="hapi-source-markdown" data-document-markdown><SourceMarkdown text={props.content.text} complete={props.content.eof}
                        context={context} fileDrag={ctx.fileDrag.actions} documentPath={metadata?.absolutePath ?? resolveWorkspacePath(context.owner.binding.root, file.path)} language={language}
                        openFile={(path, line) => {
                            const address = fileAddressFor(props.sessionId, context.owner.binding.root, path)
                            const options = line === undefined ? {} : { params: { line } }
                            if (pane) pane.openResource(address, options)
                            else ctx.sidebarRight.openResourceIn(props.sessionId, address, options)
                        }}/></div>
                }
                wrapped = props => isSourceSessionId(props.sessionId) ? <BoundMarkdown {...props}/> : createElement(Official, props)
                const inject = entry.inject as ((sessionId: SessionId) => Record<string, unknown>) | undefined
                remove = ctx.slots.register({ name: 'sidebar.right.tab.document', key, priority: (entry.options.priority ?? 0) - 1,
                    ...(entry.locale ? { locale: entry.locale as keyof LocaleNamespaceMap } : {}), inject: (sessionId: SessionId) => inject?.(sessionId) ?? {},
                }, wrapped)
            } finally { changing = false }
        }
        const unsubscribe = ctx.slots.subscribe('sidebar.right.tab.document', update)
        update()
        return () => { unsubscribe(); remove?.() }
    })
    return () => {
        for (const entry of resolvedContexts.values()) entry.release()
        resolvedContexts.clear()
        dispose()
        style.remove()
    }
}
