import { expect, test, vi } from 'vitest'
import {
    extractVirtualLines,
    isLogLikePath,
    shouldUseLargeDocumentViewer,
} from '../../src/client/source-large-document.tsx'
import {
    downloadSourceFile,
    formatBytesCompact,
    formatDownloadProgress,
    type DownloadProgress,
} from '../../src/client/source-path-actions.tsx'
import { SOURCE_DOWNLOAD_PATH } from '../../src/shared/source-upload.ts'
import type { SourceFileClient } from '../../src/client/source-workspace-provider.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
    Button: (props: Record<string, unknown>) => null,
}))

test('shouldUseLargeDocumentViewer routes large and .log/.jsonl files away from synchronous Shiki highlighting', () => {
    const smallCode = 'const x = 1;\nconst y = 2;\n'
    const smallStats = extractVirtualLines({ kind: 'text', text: smallCode, eof: true, pages: [{ offset: 1, text: smallCode, lines: 2 }] })
    expect(smallStats.lines.length).toBe(2)
    expect(shouldUseLargeDocumentViewer({ charCount: smallStats.charCount, maxLineLength: smallStats.maxLineLength, lineCount: smallStats.lines.length }, 'dsh-resource://file/session/s1/src/index.ts', 'code')).toBe(false)

    // Medium .log file (>200 lines) switches to virtualized mode immediately
    const logText = Array.from({ length: 260 }, (_, i) => `2026-12-03T19:00:${String(i % 60).padStart(2, '0')} INFO line ${i}`).join('\n')
    const logStats = extractVirtualLines({ kind: 'text', text: logText, eof: false, pages: [{ offset: 1, text: logText, lines: 260 }] })
    expect(isLogLikePath('dsh-resource://file/session/s1/logs/server.log')).toBe(true)
    expect(shouldUseLargeDocumentViewer({ charCount: logStats.charCount, maxLineLength: logStats.maxLineLength, lineCount: logStats.lines.length }, 'dsh-resource://file/session/s1/logs/server.log', 'code')).toBe(true)

    // Single minified 4 KB JSON line switches to virtualized mode even if only 1 line
    const giantLine = `{"payload":"${'a'.repeat(4500)}"}`
    const giantStats = extractVirtualLines({ kind: 'text', text: giantLine, eof: true, pages: [{ offset: 1, text: giantLine, lines: 1 }] })
    expect(shouldUseLargeDocumentViewer({ charCount: giantStats.charCount, maxLineLength: giantStats.maxLineLength, lineCount: giantStats.lines.length }, 'dsh-resource://file/session/s1/data.json', 'code')).toBe(true)
})

test('downloadSourceFile uses binary HTTP streaming route with live progress and hands off >128 MiB to nativeUrl', async () => {
    const sessionId = 'hhpi:m1:s1:antigravity:sess-1'
    const progressEvents: DownloadProgress[] = []
    const chunkA = new Uint8Array([1, 2, 3, 4])
    const chunkB = new Uint8Array([5, 6, 7, 8, 9, 10])

    let fetchedUrl = ''
    const makeClient = (fetcher: typeof fetch): SourceFileClient => ({
        async resolve() {
            return {
                owner: { scope: 'acc:1', binding: { target: { hostId: 'win-1', sessionId }, machineId: 'm1', workspaceId: 'w1', root: 'C:\\repo', pathStyle: 'win32' } },
                services: {
                    binding: { target: { hostId: 'win-1', sessionId }, machineId: 'm1', workspaceId: 'w1', root: 'C:\\repo', pathStyle: 'win32' },
                    files: {
                        async stat() { return { absolutePath: 'C:\\repo\\big.log', version: 'v1', bytes: 10 } },
                        async readBytes() { return { absolutePath: 'C:\\repo\\big.log', version: 'v1', offset: 0, data: new Uint8Array([99]), eof: true } },
                        async read() { throw new Error('unused') },
                        async list() { throw new Error('unused') },
                        changes() { throw new Error('unused') },
                    },
                    documents: {} as never,
                },
                transport: { hostId: 'win-1', fetch: fetcher },
            }
        },
    })

    // 1) Streaming path reports progress and reassembles exact binary payload
    const streamClient = makeClient(async input => {
        fetchedUrl = String(input)
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(chunkA)
                controller.enqueue(chunkB)
                controller.close()
            },
        })
        return new Response(stream, {
            status: 200,
            headers: {
                'content-length': '10',
                'x-hapi-file-name': encodeURIComponent('big.log'),
            },
        })
    })
    const res = await downloadSourceFile(streamClient, sessionId, 'C:\\repo\\big.log', new AbortController().signal, p => progressEvents.push(p))
    expect(fetchedUrl.startsWith(`${SOURCE_DOWNLOAD_PATH}?`)).toBe(true)
    expect(res.fileName).toBe('big.log')
    expect(res.blob).toBeDefined()
    expect(new Uint8Array(await res.blob!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
    expect(progressEvents.some(p => p.phase === 'downloading' && p.loaded === 10 && p.total === 10)).toBe(true)
    expect(formatDownloadProgress({ loaded: 5 * 1024 * 1024, total: 10 * 1024 * 1024, bytesPerSecond: 2 * 1024 * 1024, phase: 'downloading' }, true)).toMatch(/50%.*5\.0 MB\/10\.0 MB.*2\.0 MB\/s/)
    expect(formatBytesCompact(1536)).toBe('1.5 KB')

    // 2) Huge >128 MiB file hands off to nativeUrl without reading into JS RAM
    let cancelled = false
    const hugeClient = makeClient(async () => {
        const stream = new ReadableStream<Uint8Array>({
            cancel() { cancelled = true },
        })
        const resp = new Response(stream, {
            status: 200,
            headers: { 'content-length': String(200 * 1024 * 1024), 'x-hapi-file-name': 'huge.bin' },
        })
        Object.defineProperty(resp, 'url', { value: 'https://hub.local/hapi-dsh/machine/win-1/api/hhpi/workspace/download?sessionId=x&path=huge.bin' })
        return resp
    })
    const hugeRes = await downloadSourceFile(hugeClient, sessionId, 'C:\\repo\\huge.bin')
    expect(hugeRes.blob).toBeUndefined()
    expect(hugeRes.nativeUrl).toMatch(/\/api\/hhpi\/workspace\/download/)
    expect(cancelled).toBe(true)

    // 3) 404 from older Runner falls back seamlessly to readBytes
    const fallbackClient = makeClient(async () => new Response('Not Found', { status: 404 }))
    const fbRes = await downloadSourceFile(fallbackClient, sessionId, 'C:\\repo\\big.log')
    expect(fbRes.blob).toBeDefined()
    expect(new Uint8Array(await fbRes.blob!.arrayBuffer())).toEqual(new Uint8Array([99]))
})
