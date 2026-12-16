import { userErrorText } from './error-policy.ts'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
/** Documents inside the official resource/tab/document lifecycle. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { CodeBlock, ImageLightbox, languageForPath } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { PropsRenderSlots, PropsRuntime, SlotHookFactory, SlotMap } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { WORKSPACE_DOCUMENT_PROTOCOL, ARTIFACT_TAB_ID, ARTIFACT_TAB_KIND, parseWorkspaceDocumentAddress } from '../workspace/artifacts.ts'
import type { WorkspaceResource } from '../workbench-types.ts'
import { workspaceArtifactPresentation, artifactViewers, loadWorkspaceArtifact, readWorkspaceArtifactBytes, type ArtifactPresentation, type ArtifactViewer, type LoadedWorkspaceArtifact } from './artifact-content.ts'
import { SourceMarkdown, sourceMarkdownLabels } from './source-markdown.tsx'
import type { SourceFileClient } from './source-workspace-provider.ts'
import { DocumentSelectionButton } from './document-selection.tsx'
import { errorMessage } from './controller.ts'
import { borrowArtifactBodies, DOCUMENT_PREFIX } from './artifact-bodies.ts'
import { downloadSourceFile, formatDownloadProgress, type DownloadProgress } from './source-path-actions.tsx'
import { extractVirtualLines, shouldUseLargeDocumentViewer, VirtualizedDocumentBody } from './source-large-document.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface ResourceProtocolMap { 'hhpi-document': WorkspaceResource }
    interface SlotMap { 'hapi.artifact.document': SlotMap['sidebar.right.tab.document'] }
}
declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
    interface SidebarRightResourceParamsMap { 'hapi-artifact': { viewer?: ArtifactViewer; wrap?: boolean; line?: number } }
}
type ArtifactBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsRenderSlots<'hapi.artifact.document'>
const tabInfoFactory: SlotHookFactory<'sidebar.right.tab.document', UseSidebarRightTabInfo> = (_standard, reader) => reader

const styles = `
.hapi-artifact{display:flex;flex-direction:column;min-height:0;height:100%;color:inherit}
.hapi-artifact-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:7px;padding:8px 12px;border-bottom:1px solid var(--border-secondary,#8885);font-size:12px}
.hapi-artifact-toolbar strong{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:60px}
.hapi-artifact button,.hapi-artifact select{font:inherit;color:inherit;background:var(--bg-secondary,transparent);border:1px solid var(--border-secondary,#8886);border-radius:5px;padding:5px 8px;cursor:pointer}
.hapi-artifact button:disabled{opacity:.5;cursor:default}.hapi-artifact-toolbar label{display:flex;align-items:center;gap:4px}
.hapi-artifact-content{min-height:0;flex:1;overflow:auto;position:relative}.hapi-artifact-status{padding:14px;overflow-wrap:anywhere}.hapi-artifact-status[role=alert]{color:var(--text-error,#dc6670)}
.hapi-artifact-content>div[data-pdf-preview],.hapi-artifact-content>iframe[data-html-preview]{height:100%;width:100%;border:0}
.hapi-source-markdown{padding:16px;line-height:1.6;overflow-wrap:anywhere}.hapi-artifact-code{height:100%;min-height:0}.hapi-artifact-source{font-size:11px;opacity:.7;padding:5px 12px;overflow-wrap:anywhere}
.hapi-artifact-image{display:flex;align-items:flex-start;justify-content:center;min-height:100%;padding:16px;box-sizing:border-box}.hapi-artifact-image>button{border:0;padding:0;background:transparent;max-width:100%}.hapi-artifact-image img{max-width:100%;height:auto;display:block}
`

function ArtifactImage({ data, mimeType, name, language, visible }: { data: Uint8Array<ArrayBuffer>; mimeType: string; name: string; language: string; visible: boolean }) {
    const [url, setUrl] = useState<string | null>(null), [open, setOpen] = useState(false)
    const close = useCallback(() => setOpen(false), [])
    useEffect(() => { const next = URL.createObjectURL(new Blob([data], { type: mimeType })); setUrl(next); return () => { URL.revokeObjectURL(next) } }, [data, mimeType])
    useEffect(() => { if (!visible) setOpen(false) }, [visible])
    const zh = language.startsWith('zh')
    return url ? <div className="hapi-artifact-image"><button type="button" aria-label={zh ? '打开原始图片' : 'Open original image'} onClick={() => setOpen(true)}><img src={url} alt={name} draggable={false}/></button>
        {open && visible && <ImageLightbox src={url} alt={name} onClose={close} labels={{ dialog: zh ? '图片' : 'Image', close: zh ? '关闭' : 'Close' }}/>}</div> : null
}

/** Metadata and bytes share the captured account/source authority of this tab occurrence. */
export function ArtifactContent(props: ArtifactBodyProps & { ctx: Context; client: SourceFileClient; resource: WorkspaceResource; language: string }) {
    const { ctx, client, resource, language } = props, { tab } = props.useTabInfo(), zh = language.startsWith('zh')
    const address = tab.contentId
    const [revision, setRevision] = useState(0), [loaded, setLoaded] = useState<LoadedWorkspaceArtifact | null>(null)
    const [presentation, setPresentation] = useState<ArtifactPresentation | null>(null), [error, setError] = useState<string | null>(null)
    const [loading, setLoading] = useState(true), [downloading, setDownloading] = useState(false)
    const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
    const download = useRef<AbortController | null>(null), scrollport = useRef<HTMLElement | null>(null)
    const definitions = useSyncExternalStore(ctx.documentPreviews.subscribe, ctx.documentPreviews.getSnapshot)
    const choice = tab.navigation.params && 'viewer' in tab.navigation.params ? tab.navigation.params.viewer : undefined
    const wrap = tab.navigation.params && 'wrap' in tab.navigation.params ? tab.navigation.params.wrap !== false : true
    const choices = loaded ? artifactViewers(loaded.metadata, ctx.documentPreviews.candidates(loaded.metadata.fileName)) : []
    const viewer = choice && choices.includes(choice) ? choice : choices[0]
    const refresh = useCallback(() => setRevision(value => value + 1), [])
    useEffect(() => tab.actions.bindCommands({ refresh }), [tab.actions, refresh])
    useEffect(() => {
        const controller = new AbortController(), signal = AbortSignal.any([controller.signal, tab.signal])
        setLoading(true); setLoaded(null); setPresentation(null); setError(null); setDownloading(false); setDownloadProgress(null)
        void loadWorkspaceArtifact(client, resource, signal).then(value => { if (!signal.aborted) setLoaded(value) }, failure => { if (!signal.aborted) { setError(errorMessage(failure)); setLoading(false) } })
        return () => { controller.abort(); download.current?.abort(); download.current = null }
    }, [address, revision, client, tab.signal])
    useEffect(() => {
        if (!loaded) return
        if (!viewer) { setLoading(false); return }
        const controller = new AbortController(), signal = AbortSignal.any([controller.signal, tab.signal])
        setLoading(true); setPresentation(null); setError(null)
        void workspaceArtifactPresentation(loaded, viewer, signal).then(value => {
            if (!signal.aborted) { setPresentation(value); setLoading(false) }
        }, failure => { if (!signal.aborted) { setError(errorMessage(failure)); setLoading(false) } })
        return () => { controller.abort() }
    }, [loaded, viewer, tab.signal])
    useEffect(() => {
        if (!loaded) return
        const revoked = () => { download.current?.abort(); setLoaded(null); setPresentation(null); setLoading(false); setDownloading(false); setError(zh ? '登录状态或权限已变更，请重新加载文档。' : 'Your sign-in or permission changed. Reload the document.') }
        try {
            const access = ctx.hhpiSessions.captureWorkspaceAccess(props.sessionId)
            access.assertCurrent(); access.signal.throwIfAborted()
            if (access.scope !== loaded.context.owner.scope) { revoked(); return }
            access.signal.addEventListener('abort', revoked, { once: true })
            return () => access.signal.removeEventListener('abort', revoked)
        } catch { revoked() }
    }, [loaded, ctx, props.sessionId, zh])
    void definitions
    const downloadOriginal = async (): Promise<void> => {
        if (!loaded || download.current) return
        const controller = new AbortController(); download.current = controller; setDownloading(true); setError(null); setDownloadProgress({ loaded: 0, total: loaded.metadata.bytes, phase: 'connecting' })
        const signal = AbortSignal.any([controller.signal, tab.signal])
        try {
            if (resource.document.kind === 'file') {
                const result = await downloadSourceFile(client, props.sessionId, resource.document.path, signal, next => {
                    if (!signal.aborted) setDownloadProgress(next)
                })
                signal.throwIfAborted()
                const link = document.createElement('a')
                if (result.nativeUrl) {
                    link.href = result.nativeUrl; link.download = result.fileName; link.rel = 'noopener'; link.click()
                } else if (result.blob) {
                    const url = URL.createObjectURL(result.blob)
                    link.href = url; link.download = loaded.metadata.fileName || result.fileName; link.click()
                    setTimeout(() => URL.revokeObjectURL(url), 30_000)
                }
            } else {
                const bytes = await readWorkspaceArtifactBytes(loaded, signal)
                signal.throwIfAborted()
                const url = URL.createObjectURL(new Blob([bytes], { type: loaded.metadata.mimeType })), link = document.createElement('a')
                link.href = url; link.download = loaded.metadata.fileName; link.click()
                setTimeout(() => URL.revokeObjectURL(url), 30_000)
            }
        } catch (failure) { if (!signal.aborted) setError(errorMessage(failure)) }
        finally { if (download.current === controller) { download.current = null; if (!signal.aborted) { setDownloading(false); setDownloadProgress(null) } } }
    }
    const cancelDownload = (): void => {
        download.current?.abort()
        download.current = null
        setDownloading(false)
        setDownloadProgress(null)
    }
    const choose = (next: { viewer?: ArtifactViewer; wrap?: boolean }): void => ctx.sidebarRight.tabDomain.navigate(props.sessionId, tab.id,
        { address, params: { ...(choice ? { viewer: choice } : {}), wrap, ...next } })
    const labels = sourceMarkdownLabels(language)
    const viewerName = (value: ArtifactViewer): string => ({ pdf: 'PDF', markdown: 'Markdown', code: zh ? '代码' : 'Code', text: zh ? '原文' : 'Source text', image: zh ? '图片' : 'Image', html: zh ? 'HTML 静态预览' : 'Static HTML' })[value]
    const body = (): ReactNode => {
        if (!presentation || !loaded) return null
        const { content } = presentation
        if (presentation.viewer === 'markdown' && content.kind === 'text') return <div className="hapi-source-markdown" data-document-markdown><SourceMarkdown text={content.text} complete={content.eof}
            context={loaded.context} fileDrag={ctx.fileDrag.actions} {...(resource.document.kind === 'file' ? { documentPath: resource.document.path } : {})} language={language}
            openFile={(path, line) => tab.actions.openResource(sessionFileAddress(props.sessionId, path), line === undefined ? {} : { params: { line } })}/></div>
        if (presentation.viewer === 'code' && content.kind === 'text') {
            const stats = extractVirtualLines(content)
            const pathHint = resource.document.kind === 'file' ? resource.document.path : loaded.metadata.fileName
            if (shouldUseLargeDocumentViewer({ charCount: stats.charCount, maxLineLength: stats.maxLineLength, lineCount: stats.lines.length }, pathHint, 'code')) {
                return <VirtualizedDocumentBody stats={stats} wrap={wrap} language={language} mode="code"/>
            }
            return <CodeBlock className="hapi-artifact-code" code={content.text} lang={languageForPath(loaded.metadata.fileName)} streaming={false}
                lineNumbers wrap={wrap} copyLabel={labels.code.copyLabel} copiedLabel={labels.code.copiedLabel} toolbarLabels={labels.code.toolbarLabels}/>
        }
        if (presentation.viewer === 'image' && content.kind === 'bytes') return <ArtifactImage data={content.data} mimeType={loaded.metadata.mimeType} name={loaded.metadata.fileName} language={language} visible={tab.visible}/>
        return props.renderSlot('hapi.artifact.document', { content, resourceAddress: address, wrap,
            addResource: item => ctx.resources.pin(item, tab.signal), setResources: resources => { for (const item of resources) ctx.resources.pin(item, tab.signal) },
            scrollportRef: element => { scrollport.current = element },
        }, { entryKey: `${DOCUMENT_PREFIX}${presentation.viewer}`, hookContext: props.useTabInfo,
            fallback: <p role="alert" className="hapi-artifact-status">{zh ? '文档暂时无法预览，可以下载原文件。' : 'The preview is unavailable. You can download the original document.'}</p>,
        })
    }
    return <section className="hapi-artifact" data-hhpi-document-source={resource.target.sessionId}>
        <header className="hapi-artifact-toolbar">{loaded && <DocumentSelectionButton ctx={ctx} sessionId={props.sessionId} owner={loaded.context.owner}
            path={resource.document.kind === 'file' ? resource.document.path : `${resource.document.kind}:${resource.document.id}`} version={loaded.metadata.version} zh={zh}/>}
            <strong title={loaded?.metadata.fileName}>{loaded?.metadata.fileName ?? (zh ? '文档' : 'Document')}</strong>
            {choices.length > 1 && <select aria-label={zh ? '文档显示方式' : 'Document viewer'} value={viewer} onChange={event => choose({ viewer: event.currentTarget.value as ArtifactViewer })}>{choices.map(value => <option key={value} value={value}>{viewerName(value)}</option>)}</select>}
            {(viewer === 'code' || viewer === 'text') && <label><input type="checkbox" checked={wrap} onChange={event => choose({ wrap: event.currentTarget.checked })}/>{zh ? '换行' : 'Wrap'}</label>}
            <button type="button" onClick={refresh} disabled={loading}>{zh ? '重新读取' : 'Reload'}</button>
            <button type="button" disabled={!loaded || downloading} onClick={() => { void downloadOriginal() }}>{downloading ? (downloadProgress ? formatDownloadProgress(downloadProgress, zh) : (zh ? '正在下载…' : 'Downloading…')) : (zh ? '下载原件' : 'Download original')}</button>
            {downloading && <button type="button" onClick={cancelDownload}>{zh ? '取消' : 'Cancel'}</button>}
        </header>
        {viewer === 'html' && <div className="hapi-artifact-source">{zh ? 'HTML 预览。' : 'HTML preview.'}</div>}
        <div className="hapi-artifact-content">{error && <p role="alert" className="hapi-artifact-status">{userErrorText(error, language)}</p>}
            {loading ? <p role="status" className="hapi-artifact-status">{zh ? '正在读取文档…' : 'Loading document…'}</p> : !viewer && loaded ? <p className="hapi-artifact-status">{zh ? '此文件没有可用的文档预览器；可下载原始文件。' : 'No document preview is available for this file. Download the original file.'}</p> : body()}
        </div>
    </section>
}

export function installArtifactPreview(ctx: Context, client: SourceFileClient): () => void {
    const scope = ctx.inject(['resources', 'documentPreviews'], child => {
        const disposers: Array<() => void> = []
        const style = document.createElement('style'); style.textContent = styles; document.head.append(style); disposers.push(() => style.remove())
        disposers.push(child.resources.register({ protocol: WORKSPACE_DOCUMENT_PROTOCOL, async *open(address, { signal }) {
            if (signal.aborted) return
            const resource = parseWorkspaceDocumentAddress(address)
            if (!resource) { yield { ok: false, error: new RemoteError('gateway/internal', 'Invalid source document address', {}) }; return }
            yield { ok: true, value: resource }
        } }))
        disposers.push(child.sidebarRightTabs.register({ id: ARTIFACT_TAB_ID, kind: ARTIFACT_TAB_KIND, keepMounted: true,
            patterns: [`dsh-resource://${WORKSPACE_DOCUMENT_PROTOCOL}/[\\s\\S]+`], priority: 'fallback',
            canOpen: address => parseWorkspaceDocumentAddress(address) !== null, title: () => child.locale.getSnapshot().active.startsWith('zh') ? '文档' : 'Document',
        }))
        const Body = (props: ArtifactBodyProps) => {
            const { tab } = props.useTabInfo(), state = props.useResource<'hhpi-document'>(tab.contentId), resource = state.value
            const language = useSyncExternalStore(listener => child.locale.subscribe(listener), () => child.locale.getSnapshot().active)
            if (!resource) return <p className="hapi-artifact-status" role={state.status === 'failed' ? 'alert' : 'status'}>{state.failure ? userErrorText(state.failure, language, '无法打开文档，请重试。', 'Could not open the document. Try again.') : language.startsWith('zh') ? '正在打开文档…' : 'Opening document…'}</p>
            const hostId = child.get('sourceWorkspaceTransport')?.hostId ?? 'local'
            if (resource.target.sessionId !== props.sessionId || resource.target.hostId !== hostId) return <p role="alert" className="hapi-artifact-status">{language.startsWith('zh') ? '无法打开该文档：所属会话与当前窗格不一致。' : 'This document belongs to a different session. Open it in that session.'}</p>
            return <ArtifactContent key={tab.contentId} {...props} ctx={child} client={client} resource={resource} language={language}/>
        }
        disposers.push(child.slots.inject('sidebar.right.pane.tab', () => child.slots.register({ name: 'sidebar.right.pane.tab', key: ARTIFACT_TAB_ID,
            children: { 'hapi.artifact.document': { kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: tabInfoFactory } } } },
        }, Body)))
        disposers.push(child.slots.inject('hapi.artifact.document', () => borrowArtifactBodies(child)))
        return () => { for (const dispose of disposers.reverse()) dispose() }
    })
    return () => { void scope.dispose() }
}
