/** Resolve authored paths only within an explicitly identified source workspace. */
import { isAbsoluteWorkspacePath, pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { WORKBENCH_DOCUMENT_PATH, type WorkbenchSource } from '../workbench-types.ts'

function stripFileUrlPrefix(raw: string): string {
    if (!/^file:\/\//iu.test(raw)) return raw
    const stripped = raw.replace(/^file:\/\/(?:localhost)?/iu, '')
    if (/^\/[a-z](?::|%3a)[/\\]/iu.test(stripped)) return stripped.slice(1).replace(/^([a-z])%3a/iu, '$1:')
    if (/^[a-z](?::|%3a)[/\\]/iu.test(stripped)) return stripped.replace(/^([a-z])%3a/iu, '$1:')
    return stripped
}

/** Rewrite markdown `file://` link/image targets into local paths so DSH's MarkdownText renders clickable file chips instead of inert `file:` anchors. */
export function normalizeMarkdownFileLinks(text: string): string {
    if (!/file:\/\//iu.test(text)) return text
    // Only change the scheme. Markdown owns the destination boundary, including
    // balanced parentheses, angle-bracket destinations and optional titles.
    const rewrite = (prose: string): string => prose
        .replace(/(\]\([ \t]*<?|^[ \t]*\[[^\]\n]+\]:[ \t]*<?)file:\/\/(?:localhost)?(?:\/(?=[a-z](?::|%3a)[/\\])|(?=[a-z](?::|%3a)[/\\]|\/))/gimu, '$1')
        .replace(/<file:\/\/(?:localhost)?(\/?[^<>\r\n]*)>/giu, (_match, path: string) => {
            const local = stripFileUrlPrefix('file://' + path)
            return '[' + local.replace(/[[\]\\]/gu, '\\$&') + '](<' + local + '>)'
        })
    // Markdown examples keep their authored bytes, including file: URLs.
    return text.split(/(^ {0,3}(?:`{3,}[^\n]*\n[\s\S]*?(?:^ {0,3}`{3,}[ \t]*$|(?![\s\S]))|~{3,}[^\n]*\n[\s\S]*?(?:^ {0,3}~{3,}[ \t]*$|(?![\s\S])))|`+[^`\n]*`+)/gmu)
        .map((part, index) => index % 2 ? part : rewrite(part)).join('')
}

/** Parse an `<a href="file://...">` target into a local workspace path and optional 1-based line number. */
export function parseFileUrlDestination(href: string): { path: string; line?: number } | undefined {
    if (!/^file:\/\//iu.test(href)) return undefined
    const hashIndex = href.indexOf('#')
    const fragment = hashIndex >= 0 ? href.slice(hashIndex + 1) : ''
    let path = sourceDocumentPath(href)
    if (!path) return undefined
    let line: number | undefined
    const colonLine = /:(\d+)(?::\d+|-(\d+))?$/u.exec(path)
    if (colonLine) {
        path = path.slice(0, -colonLine[0].length)
        const n = Number(colonLine[1])
        if (Number.isSafeInteger(n) && n >= 1) line = n
    } else if (fragment) {
        const fragLine = /^L(\d+)(?:-L\d+)?$/u.exec(fragment)
        if (fragLine) {
            const n = Number(fragLine[1])
            if (Number.isSafeInteger(n) && n >= 1) line = n
        }
    }
    return path ? (line === undefined ? { path } : { path, line }) : undefined
}

export function sourceDocumentPath(destination: string, documentPath?: string): string | undefined {
    const wasFileUrl = /^file:\/\//iu.test(destination)
    const normalizedDestination = stripFileUrlPrefix(destination)
    const suffix = normalizedDestination.search(/[?#]/u)
    let path: string
    try { path = decodeURIComponent(suffix < 0 ? normalizedDestination : normalizedDestination.slice(0, suffix)) }
    catch { return undefined }
    path = stripFileUrlPrefix(path)
    if (wasFileUrl && /^\/[a-z]:[/\\]/iu.test(path)) path = path.slice(1)
    if (!path || /[\u0000-\u001f\u007f]/u.test(path)) return undefined
    const windowsDrive = /^[a-z]:[/\\]/iu.test(path)
    if (!windowsDrive && /^[a-z][a-z\d+.-]*:/iu.test(path)) return undefined
    if (!isAbsoluteWorkspacePath(path)) {
        if (!documentPath || !isAbsoluteWorkspacePath(documentPath)) return undefined
        path = pathPartsOf(documentPath).directory + path.replaceAll('\\', '/')
    }
    const unc = /^[/\\]{2}([^/\\]+)[/\\]([^/\\]+)(?:[/\\]|$)/u.exec(path)
    const drive = /^[a-z]:[/\\]/iu.exec(path)
    const separator = unc || drive ? '\\' : '/'
    const root = unc ? `\\\\${unc[1]}\\${unc[2]}\\` : drive ? drive[0].slice(0, 2) + separator : '/'
    const body = path.slice(unc?.[0].length ?? drive?.[0].length ?? 1)
    const segments: string[] = []
    for (const segment of body.split(separator === '/' ? '/' : /[/\\]/u)) {
        if (segment === '..') segments.pop()
        else if (segment !== '' && segment !== '.') segments.push(segment)
    }
    return root + segments.join(separator)
}

/** Same authenticated binary route as a source download, now with a real session and machine. */
export function sourceDocumentUrl(source: WorkbenchSource, path: string, base: string): string {
    const address = new URL(WORKBENCH_DOCUMENT_PATH, base)
    if (!['http:', 'https:'].includes(address.protocol)) throw new Error('Source media requires the authenticated Web Host')
    address.searchParams.set('request', JSON.stringify({ source, document: { kind: 'file', path, ...(source.machineId ? { machineId: source.machineId } : {}) } }))
    return address.href
}

export function sourceDocumentImageUrl(source: WorkbenchSource, destination: string, base: string, documentPath?: string): string | undefined {
    const path = sourceDocumentPath(destination, documentPath)
    return path === undefined ? undefined : sourceDocumentUrl(source, path, base)
}
