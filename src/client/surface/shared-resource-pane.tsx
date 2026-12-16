import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { parseFileAddress, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { remoteValue } from '../../client-api.ts'
import { parseWorkspaceDocumentAddress, parseSourceDocumentResourceAddress } from '../../workspace/artifacts.ts'
import type { WorkspaceResource, WorkspaceTarget } from '../../workbench-types.ts'
import { parseCanonicalWorkspaceSession } from '../../shared/session-resource-id.ts'
import { loadWorkspaceArtifact, readWorkspaceArtifactBytes, type LoadedWorkspaceArtifact } from '../artifact-content.ts'
import { SourceMarkdown, sourceMarkdownLabels } from '../source-markdown.tsx'
import { DocumentSelectionButton } from '../document-selection.tsx'
import { extractVirtualLines, shouldUseLargeDocumentViewer, VirtualizedDocumentBody } from '../source-large-document.tsx'
import { sourceDocumentPath } from '../source-document-path.ts'
import { SourceEdit } from '../source-file-actions.tsx'
import { SourceDownload, downloadSourceFile, type DownloadProgress } from '../source-path-actions.tsx'
import { SourceFileEdit } from '../source-file-edit.ts'
import { userErrorText } from '../error-policy.ts'
import { captureReadySourceWorkspace } from '../source-workspace-client.ts'
function resourceFor(address: string, target: WorkspaceTarget): WorkspaceResource {
    const decoded = parseWorkspaceDocumentAddress(address)
    if (decoded?.target.sessionId === target.sessionId && decoded.target.hostId === target.hostId) return decoded
    const file = parseFileAddress(address)
    if (file?.scope === 'session' && file.sessionId === target.sessionId) return { target, document: { kind: 'file', path: file.path } }
    const ref = parseSourceDocumentResourceAddress(address.replace(/^dsh-resource:\/\/artifact\//, 'dsh-resource://hapi-artifact/'))
    if (ref?.source.sourceSessionId === target.sessionId) {
        const doc = ref.document
        return { target, document: doc.kind === 'artifact' ? { kind: 'artifact', id: doc.artifactId } : { kind: 'generated-media', id: doc.imageId } }
    }
    const url = new URL(address)
    if (url.protocol === 'dsh-resource:' && url.host === 'artifact' && !url.username && !url.password && !url.hash) {
        const parts = url.pathname.slice(1).split('/').map(decodeURIComponent)
        const id = parts.length === 1 ? parts[0] : parts.length === 3 && parts[0] === 'session' && parts[1] === target.sessionId ? parts[2] : undefined
        if (id) return { target, document: { kind: 'artifact', id } }
    }
    throw new Error('This document address does not belong to this conversation.')
}

interface Preview { name: string; absolutePath?: string; text?: string; url?: string; downloadUrl?: string; mime?: string; loaded?: LoadedWorkspaceArtifact }
export function SharedResourcePane({ ctx, hostId, sessionId, address, line, open, focusConversation, guard }: {
    ctx: Context; hostId: string; sessionId: string; address: string; line?: number | undefined
    focusConversation(): string
    guard(check: () => boolean): () => void
    open(address: string, line?: number): void
}) {
    const [preview, setPreview] = useState<Preview>(), [error, setError] = useState<unknown>()
    const [editor, setEditor] = useState<SourceFileEdit>(), [raw, setRaw] = useState(line !== undefined), [revision, refresh] = useState(0)
    const mayClose = () => !editor || editor.getSnapshot().busy !== 'save' && (!editor.dirty || editor.retained)
    useEffect(() => guard(mayClose), [editor, guard])
    useEffect(() => { setRaw(line !== undefined) }, [address, line])
    const selected = useRef<HTMLElement>(null)
    const language = ctx.locale.getSnapshot().active, zh = language.startsWith('zh')
    const resource = useMemo(() => {
        try { return resourceFor(address, { hostId, sessionId }) } catch { return undefined }
    }, [address, hostId, sessionId])
    const path = resource?.document.kind === 'file' ? resource.document.path : undefined
    const fileName = path?.split(/[\\/]/).at(-1) || path
    // A download has its own lifetime. Retrying or finishing the preview must not cancel it.
    const download = useCallback(async (signal: AbortSignal, report: (next: DownloadProgress) => void) => {
        if (!path || !fileName) throw new Error('Missing file path.')
        if (parseCanonicalWorkspaceSession(sessionId).source) {
            const access = await captureReadySourceWorkspace(ctx, sessionId, signal)
            const active = AbortSignal.any([signal, access.signal])
            active.throwIfAborted()
            const result = await downloadSourceFile(ctx.sourceFiles, sessionId, path, active, report, hostId)
            active.throwIfAborted()
            return result
        }
        const bytes = remoteValue(await ctx.remote.workspaceFiles.readBytes(sessionId as SessionId, path, {}, signal))
        signal.throwIfAborted()
        if (bytes.offset !== 0 || !bytes.eof || bytes.data.length !== bytes.bytes) throw new Error('Incomplete file download.')
        return { fileName, blob: new Blob([new Uint8Array(bytes.data)]) }
    }, [ctx, hostId, sessionId, path, fileName])
    useEffect(() => {
        const lifetime = new AbortController(), { signal } = lifetime
        let image: string | undefined, textHref: string | undefined
        const makeTextHref = (content: string, format?: { bom: boolean; eol: '\r\n' | '\n' }, mime = 'text/plain;charset=utf-8') => {
            const rawText = format ? (format.bom ? '\uFEFF' : '') + (format.eol === '\r\n' ? content.replaceAll('\n', '\r\n') : content) : content
            return typeof URL.createObjectURL === 'function' ? (textHref = URL.createObjectURL(new Blob([rawText], { type: mime }))) : `data:${mime},${encodeURIComponent(rawText)}`
        }
        const load = async (): Promise<Preview> => {
            if (!resource) throw new Error('This document address does not belong to this conversation.')
            // These containers have no inline viewer. Only transfer their bytes on demand.
            if (fileName && /\.(?:pptx?|docx?|xlsx?|zip|7z|rar|tar|gz)$/i.test(fileName)) return { name: fileName }
            if (parseCanonicalWorkspaceSession(sessionId).source) {
                const access = await captureReadySourceWorkspace(ctx, sessionId, signal)
                const revoke = () => { lifetime.abort(); setPreview(undefined); setEditor(undefined); setError(new Error('Source access changed.')) }
                access.signal.throwIfAborted()
                access.signal.addEventListener('abort', revoke, { once: true, signal })
                const loaded = await loadWorkspaceArtifact(ctx.sourceFiles, resource, signal)
                if (loaded.metadata.mimeType.startsWith('image/') || loaded.metadata.text === null) {
                    if (path && !loaded.metadata.mimeType.startsWith('image/') && loaded.metadata.mimeType !== 'application/pdf')
                        return { loaded, name: loaded.metadata.fileName }
                    const bytes = await readWorkspaceArtifactBytes(loaded, signal)
                    signal.throwIfAborted()
                    image = URL.createObjectURL(new Blob([bytes], { type: loaded.metadata.mimeType }))
                    return { loaded, url: image, mime: loaded.metadata.mimeType, name: loaded.metadata.fileName }
                }
                return { loaded, name: loaded.metadata.fileName, text: loaded.metadata.text, downloadUrl: makeTextHref(loaded.metadata.text, loaded.metadata.format, loaded.metadata.mimeType || 'text/plain;charset=utf-8') }
            }
            if (!path || resource.document.kind !== 'file') throw new Error('This session does not provide artifact access.')
            const files = ctx.remote.workspaceFiles
            const id = sessionId as SessionId, name = fileName ?? path
            if (/\.(?:png|jpe?g|webp|avif|gif|svg|bmp|ico|pdf)$/i.test(name)) {
                const bytes = remoteValue(await files.readBytes(id, path, {}, signal))
                signal.throwIfAborted()
                const ext = name.split('.').at(-1)!.toLowerCase()
                const mime = ext === 'pdf' ? 'application/pdf' : 'image/' + (ext === 'svg' ? 'svg+xml' : ext === 'jpg' ? 'jpeg' : ext)
                image = URL.createObjectURL(new Blob([new Uint8Array(bytes.data)], { type: mime }))
                return { name, url: image, mime }
            }
            const pages: string[] = []
            let version: string | undefined
            for (let offset = 1; ; ) {
                const page = remoteValue(await files.read(id, path, { offset }, signal))
                signal.throwIfAborted()
                if (version !== undefined && version !== page.version || page.offset !== offset || !page.eof && !page.lines)
                    throw new Error('The document changed while loading.')
                version = page.version; pages.push(page.text)
                if (page.eof) { const joined = pages.join('\n'), raw = typeof files.readBytes === 'function' ? await Promise.resolve().then(() => files.readBytes(id, path, {}, signal)).then(r => r ? remoteValue(r).data : null, () => null) : null; return { name, absolutePath: page.absolutePath, text: joined, downloadUrl: raw && typeof URL.createObjectURL === 'function' ? (textHref = URL.createObjectURL(new Blob([new Uint8Array(raw)], { type: 'text/plain;charset=utf-8' }))) : makeTextHref(joined) } }
                offset += page.lines
            }
        }
        setPreview(undefined); setError(undefined)
        void load().then(value => { if (!signal.aborted) setPreview(value) }, failure => { if (!signal.aborted) setError(failure) })
        return () => { lifetime.abort(); if (image) URL.revokeObjectURL(image); if (textHref) URL.revokeObjectURL(textHref) }
    }, [ctx, resource, sessionId, path, fileName, revision])
    useEffect(() => () => editor?.dispose(), [editor])
    useEffect(() => { selected.current?.scrollIntoView?.({ block: 'center' }) }, [preview, line, raw])
    const status = error ? <div className="hapi-artifact-status" role="alert">{userErrorText(error, language)} <button onClick={() => refresh(v => v + 1)}>{zh ? '重试' : 'Retry'}</button></div>
        : !preview ? <p className="hapi-artifact-status" role="status">{zh ? '正在打开文件…' : 'Opening file…'}</p> : null
    const { name, text, url, downloadUrl, mime, loaded, absolutePath }: Preview = preview ?? { name: fileName ?? '' }
    const displayPath = absolutePath ?? (path && loaded ? resolveWorkspacePath(loaded.context.owner.binding.root, path) : path)
    const label = zh ? '下载原件' : 'Download original'
    const href = url ?? downloadUrl
    const markdown = /\.(?:md|markdown|mdown)$/i.test(name) || loaded?.metadata.mimeType === 'text/markdown'
    const html = /\.html?$/i.test(name) || loaded?.metadata.mimeType === 'text/html'
    const stats = text !== undefined && (raw || !markdown && !html) ? extractVirtualLines({ kind: 'text', text, eof: true, pages: [] }) : undefined
    function body() {
        if (editor) return <SourceEdit editor={editor} writable language={language}/>
        if (url) {
            if (mime?.startsWith('image/')) return <img src={url} alt={name} style={{ maxWidth: '100%', alignSelf: 'flex-start', flexShrink: 0 }}/>
            if (mime === 'application/pdf') return <object data={url} type="application/pdf" aria-label={name} style={{ flex: 1 }}/>
        }
        if (text === undefined) return <p className="hapi-artifact-status" role="status">{zh ? '此文件暂不支持预览，请下载原件。' : 'Preview unavailable. Download the original file to open it.'}</p>
        if (html && !raw) {
            const policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">'
            return <iframe sandbox="" title={name} style={{ flex: 1 }} referrerPolicy="no-referrer" srcDoc={policy + text}/>
        }
        if (markdown && !raw) {
            if (loaded) return <SourceMarkdown text={text ?? ''} complete context={loaded.context} language={language}
                {...(path && { documentPath: resolveWorkspacePath(loaded.context.owner.binding.root, path) })} fileDrag={ctx.fileDrag.actions}
                openFile={(next, at) => open(sessionFileAddress(sessionId, next), at)}/>
            return <MarkdownDelegateProvider openFile={(value, options) => {
                const destination = sourceDocumentPath(value, absolutePath)
                if (destination) open(sessionFileAddress(sessionId, destination), options?.line)
            }}><MarkdownText text={text ?? ''} labels={sourceMarkdownLabels(language)}/></MarkdownDelegateProvider>
        }
        if (stats && shouldUseLargeDocumentViewer({ ...stats, lineCount: stats.lines.length }, name, 'code'))
            return <VirtualizedDocumentBody stats={stats} wrap mode="code" language={language} {...(line !== undefined && { targetLine: line })}/>
        return <pre>{stats?.lines.map(({ number, text }) => <div key={number}><span aria-hidden="true">{number}  </span>
            {number === line ? <mark ref={selected}>{text || ' '}</mark> : text}</div>)}</pre>
    }
    return <article className="hapi-artifact" style={{ height: '100%', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {(displayPath || name) ? <header className="hapi-artifact-toolbar" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '8px 12px', flexShrink: 0 }}>
            <bdi title={displayPath ?? name} style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', userSelect: 'text', fontSize: 13 }}>{displayPath ?? name}</bdi>
            {path ? <SourceDownload request={download} path={path} sessionId={sessionId} language={language} label={label}
                {...(href && { ready: { href, name } })}/> : href && <a href={href} download={name}>{label}</a>}
            {loaded && !editor && <DocumentSelectionButton ctx={ctx} owner={loaded.context.owner} path={path ?? name} sessionId={sessionId as SessionId}
                version={loaded.metadata.version} zh={zh} origin={{ hostId, focusConversation }}/>}
            {text !== undefined && (markdown || html) && !editor && <button aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? (zh ? '预览' : 'Preview') : (zh ? '原文' : 'Source')}</button>}
            {loaded && path && loaded.metadata.writable && loaded.context.services.mutations && <button onClick={() => {
                if (editor && !mayClose()) return
                if (editor) { setEditor(undefined); refresh(v => v + 1) }
                else setEditor(new SourceFileEdit(loaded.context, path))
            }}>{editor ? (zh ? '返回预览' : 'Preview') : (zh ? '编辑' : 'Edit')}</button>}
        </header> : null}
        <div className="hapi-artifact-content" style={{ minHeight: 0, flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
            {status ?? body()}
        </div>
    </article>
}
