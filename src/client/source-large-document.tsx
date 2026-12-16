/** Virtualized large-file & log viewer to prevent synchronous Shiki highlighting and unvirtualized DOM freezes. */
import { createElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { useVirtualizer } from '@tanstack/react-virtual'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { DocumentContent, DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { LocaleNamespaceMap, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const CODE_BODY_KEY = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/code'
const PLAIN_BODY_KEY = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/text'

export const LARGE_LOG_CHAR_THRESHOLD = 24_000
export const LARGE_LOG_LINE_THRESHOLD = 200
export const LARGE_CODE_CHAR_THRESHOLD = 100_000
export const LARGE_CODE_LINE_THRESHOLD = 700
export const LARGE_CODE_MAX_LINE_CHARS = 2_500
export const LARGE_TEXT_CHAR_THRESHOLD = 120_000
export const LARGE_TEXT_LINE_THRESHOLD = 800
export const LARGE_TEXT_MAX_LINE_CHARS = 4_000
export const FORCE_HIGHLIGHT_MAX_CHARS = 350_000
export const MAX_DISPLAY_LINE_CHARS = 2_000

const LOG_LIKE_EXTENSION = /\.(?:log|jsonl|ndjson|out|err|trace|csv|tsv)$/iu

export interface VirtualDocumentLine {
    readonly number: number
    readonly text: string
}

export interface VirtualDocumentStats {
    readonly lines: readonly VirtualDocumentLine[]
    readonly charCount: number
    readonly maxLineLength: number
}

const largeViewerStyles = `
.hapi-large-doc{display:flex;flex-direction:column;min-height:0;height:100%;width:100%;overflow:hidden;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace)}
.hapi-large-doc-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;font-family:var(--hapi-font-chrome,system-ui,sans-serif);font-size:12px;color:var(--dsw-alias-label-secondary,#666);background:var(--dsw-alias-bg-subtle,rgba(127,127,127,.08));border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));flex-shrink:0}
.hapi-large-doc-banner button{font:inherit;font-size:11px;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.35));border-radius:4px;padding:2px 8px;cursor:pointer;flex-shrink:0}
.hapi-large-doc-scroll{flex:1;min-height:0;overflow:auto;position:relative;padding:8px 0;box-sizing:border-box;font-size:12.5px;line-height:1.55;tab-size:4}
.hapi-large-doc-row{position:absolute;top:0;left:0;width:100%;display:flex;align-items:flex-start;padding:0 12px 0 0;box-sizing:border-box;white-space:pre}
.hapi-large-doc-scroll[data-wrap="true"] .hapi-large-doc-row{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.hapi-large-doc-row[data-target="true"]{background:var(--dsw-alias-bg-selection,rgba(59,130,246,.16))}
.hapi-large-doc-gutter{user-select:none;text-align:right;color:var(--dsw-alias-label-tertiary,#888);padding:0 12px 0 10px;min-width:52px;flex-shrink:0;font-variant-numeric:tabular-nums}
.hapi-large-doc-text{flex:1;min-width:0}
.hapi-large-doc-expand{margin-left:8px;font-family:var(--hapi-font-chrome,system-ui,sans-serif);font-size:11px;color:var(--dsw-alias-label-link,#2563eb);background:transparent;border:1px solid currentColor;border-radius:4px;padding:0 6px;cursor:pointer}
`

export function extractVirtualLines(content: Extract<DocumentContent, { kind: 'text' }>): VirtualDocumentStats {
    const lines: VirtualDocumentLine[] = []
    let maxLineLength = 0
    if (Array.isArray(content.pages) && content.pages.length > 0) {
        for (const page of content.pages) {
            const raw = page.text.endsWith('\n') ? page.text.slice(0, -1) : page.text
            const parts = raw === '' && page.lines === 0 ? [] : raw.split('\n')
            for (let i = 0; i < parts.length; i++) {
                const text = parts[i]!
                if (text.length > maxLineLength) maxLineLength = text.length
                lines.push({ number: page.offset + i, text })
            }
        }
    } else if (content.text.length > 0) {
        const raw = content.text.endsWith('\n') ? content.text.slice(0, -1) : content.text
        const parts = raw.split('\n')
        for (let i = 0; i < parts.length; i++) {
            const text = parts[i]!
            if (text.length > maxLineLength) maxLineLength = text.length
            lines.push({ number: i + 1, text })
        }
    }
    return { lines, charCount: content.text.length, maxLineLength }
}

export function isLogLikePath(resourceAddress: string): boolean {
    const parsed = parseFileAddress(resourceAddress)
    const candidate = parsed?.path ?? resourceAddress
    return LOG_LIKE_EXTENSION.test(candidate)
}

export function shouldUseLargeDocumentViewer(
    stats: Pick<VirtualDocumentStats, 'charCount' | 'maxLineLength'> & { lineCount: number },
    resourceAddress: string,
    mode: 'code' | 'text',
): boolean {
    if (isLogLikePath(resourceAddress) && (stats.charCount > LARGE_LOG_CHAR_THRESHOLD || stats.lineCount > LARGE_LOG_LINE_THRESHOLD)) {
        return true
    }
    if (mode === 'code') {
        return stats.charCount > LARGE_CODE_CHAR_THRESHOLD
            || stats.lineCount > LARGE_CODE_LINE_THRESHOLD
            || stats.maxLineLength > LARGE_CODE_MAX_LINE_CHARS
    }
    return stats.charCount > LARGE_TEXT_CHAR_THRESHOLD
        || stats.lineCount > LARGE_TEXT_LINE_THRESHOLD
        || stats.maxLineLength > LARGE_TEXT_MAX_LINE_CHARS
}

export function VirtualizedDocumentBody({
    stats,
    wrap,
    targetLine,
    scrollportRef,
    language,
    mode,
    onRequestOfficialHighlight,
}: {
    stats: VirtualDocumentStats
    wrap: boolean
    targetLine?: number | undefined
    scrollportRef?: (element: HTMLElement | null) => void
    language: string
    mode: 'code' | 'text'
    onRequestOfficialHighlight?: (() => void) | undefined
}) {
    const zh = language.startsWith('zh')
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const [expandedLines, setExpandedLines] = useState<ReadonlySet<number>>(() => new Set())
    const bindScroll = useCallback((el: HTMLDivElement | null) => {
        scrollRef.current = el
        scrollportRef?.(el)
    }, [scrollportRef])

    const virtualizer = useVirtualizer({
        count: stats.lines.length,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => 20,
        overscan: 20,
    })

    const scrolledTarget = useRef<number | undefined>(undefined)
    useEffect(() => {
        if (targetLine === undefined || scrolledTarget.current === targetLine) return
        const idx = stats.lines.findIndex(line => line.number === targetLine)
        if (idx < 0) return
        scrolledTarget.current = targetLine
        virtualizer.scrollToIndex(idx, { align: 'center' })
    }, [targetLine, stats.lines, virtualizer])

    const toggleExpand = useCallback((lineNumber: number) => {
        setExpandedLines(prev => {
            const next = new Set(prev)
            if (next.has(lineNumber)) next.delete(lineNumber)
            else next.add(lineNumber)
            return next
        })
    }, [])

    const items = virtualizer.getVirtualItems()
    const gutterWidth = Math.max(52, String(stats.lines.at(-1)?.number ?? stats.lines.length).length * 9 + 24)
    const canForceHighlight = mode === 'code' && onRequestOfficialHighlight && stats.charCount <= FORCE_HIGHLIGHT_MAX_CHARS

    return <div className="hapi-large-doc" data-hapi-large-doc={mode}>
        <div className="hapi-large-doc-banner" role="status">
            <span>{zh
                ? `大文件虚拟滚动模式（已加载 ${stats.lines.length.toLocaleString()} 行${mode === 'code' ? ' · 已关闭全量语法高亮以防卡顿' : ''}）`
                : `Virtualized viewer (${stats.lines.length.toLocaleString()} lines loaded${mode === 'code' ? ' · syntax highlighting bypassed for responsiveness' : ''})`}</span>
            {canForceHighlight && <button type="button" onClick={onRequestOfficialHighlight}>
                {zh ? '尝试启用语法高亮' : 'Enable highlighting'}
            </button>}
        </div>
        <div ref={bindScroll} className="hapi-large-doc-scroll" data-wrap={wrap ? 'true' : 'false'}>
            <div style={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
                {items.map(item => {
                    const row = stats.lines[item.index]!
                    const isLong = row.text.length > MAX_DISPLAY_LINE_CHARS
                    const expanded = expandedLines.has(row.number)
                    const display = isLong && !expanded ? `${row.text.slice(0, MAX_DISPLAY_LINE_CHARS)} …` : row.text
                    return <div
                        key={item.key}
                        data-index={item.index}
                        ref={virtualizer.measureElement}
                        className="hapi-large-doc-row"
                        data-textpreview-line={row.number}
                        data-target={row.number === targetLine ? 'true' : undefined}
                        style={{ transform: `translateY(${item.start}px)` }}
                    >
                        <span className="hapi-large-doc-gutter" style={{ minWidth: gutterWidth }}>{row.number}</span>
                        <span className="hapi-large-doc-text">
                            {display}
                            {isLong && <button type="button" className="hapi-large-doc-expand" onClick={() => toggleExpand(row.number)}>
                                {expanded
                                    ? (zh ? '折叠超长行' : 'Collapse line')
                                    : (zh ? `展开本行 (${(row.text.length / 1024).toFixed(1)} KB)` : `Expand (${(row.text.length / 1024).toFixed(1)} KB)`)}
                            </button>}
                        </span>
                    </div>
                })}
            </div>
        </div>
    </div>
}

export function installLargeDocumentViewer(ctx: Context): () => void {
    const style = document.createElement('style')
    style.textContent = largeViewerStyles
    document.head.append(style)

    const wrapKey = (key: string, mode: 'code' | 'text') => ctx.slots.inject('sidebar.right.tab.document', () => {
        let original: StoredEntry | undefined
        let wrapped: ComponentType<DocumentPreviewProps> | undefined
        let remove: (() => void) | undefined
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
                const GuardedBody = (props: DocumentPreviewProps) => {
                    const language = useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot().active)
                    const [forceOfficial, setForceOfficial] = useState(false)
                    const content = props.content
                    const stats = useMemo(() => content.kind === 'text' ? extractVirtualLines(content) : null, [content])
                    useEffect(() => { setForceOfficial(false) }, [props.resourceAddress])
                    if (content.kind !== 'text' || !stats) return createElement(Official, props)
                    const useVirtual = !forceOfficial && shouldUseLargeDocumentViewer(
                        { charCount: stats.charCount, maxLineLength: stats.maxLineLength, lineCount: stats.lines.length },
                        props.resourceAddress,
                        mode,
                    )
                    if (!useVirtual) return createElement(Official, props)
                    const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
                    const params = tabInfo?.tab?.navigation?.params as { line?: number } | undefined
                    return <VirtualizedDocumentBody
                        stats={stats}
                        wrap={props.wrap !== false}
                        targetLine={typeof params?.line === 'number' ? params.line : undefined}
                        scrollportRef={props.scrollportRef}
                        language={language}
                        mode={mode}
                        onRequestOfficialHighlight={mode === 'code' ? () => setForceOfficial(true) : undefined}
                    />
                }
                wrapped = GuardedBody
                const inject = entry.inject as ((sessionId: SessionId) => Record<string, unknown>) | undefined
                remove = ctx.slots.register({
                    name: 'sidebar.right.tab.document',
                    key,
                    priority: (entry.options.priority ?? 0) - 1,
                    ...(entry.locale ? { locale: entry.locale as keyof LocaleNamespaceMap } : {}),
                    inject: (sessionId: SessionId) => inject?.(sessionId) ?? {},
                }, wrapped)
            } finally { changing = false }
        }
        const unsubscribe = ctx.slots.subscribe('sidebar.right.tab.document', update)
        update()
        return () => { unsubscribe(); remove?.() }
    })

    const disposeCode = wrapKey(CODE_BODY_KEY, 'code')
    const disposePlain = wrapKey(PLAIN_BODY_KEY, 'text')
    return () => {
        disposeCode()
        disposePlain()
        style.remove()
    }
}
