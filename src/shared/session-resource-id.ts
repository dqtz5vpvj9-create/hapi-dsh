import { isSourceSessionId, parseSourceSessionId, type SourceIdentity } from '../remote/protocol.ts'

/** Stable single-layer workspace address; HHPI routes avoid duplicate machineId and nested percent-encoding. */
export function sessionResourceId(hostId: string, sessionId: string): string {
    if (hostId === 'local') return sessionId
    if (isSourceSessionId(sessionId)) {
        const source = parseSourceSessionId(sessionId)
        return source.machineId === hostId
            ? `hhpi-route:${sessionId}`
            : `hhpi-route@${encodeURIComponent(hostId)}:${sessionId}`
    }
    return `hapi-remote:${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}`
}

export function parseSessionResourceId(value: string): { hostId: string; sessionId: string } {
    if (value.startsWith('hhpi-route:')) {
        const sessionId = value.slice('hhpi-route:'.length)
        if (!isSourceSessionId(sessionId)) throw new Error('Invalid remote conversation address')
        let source: SourceIdentity
        try { source = parseSourceSessionId(sessionId) }
        catch { throw new Error('Invalid remote conversation address') }
        if (!source.machineId || source.machineId === 'local') throw new Error('Invalid remote conversation address')
        return { hostId: source.machineId, sessionId }
    }
    if (value.startsWith('hhpi-route@')) {
        const separator = value.indexOf(':', 'hhpi-route@'.length)
        if (separator < 0) throw new Error('Invalid remote conversation address')
        let hostId: string
        try { hostId = decodeURIComponent(value.slice('hhpi-route@'.length, separator)) }
        catch { throw new Error('Invalid remote conversation address') }
        const sessionId = value.slice(separator + 1)
        if (!hostId || hostId === 'local' || !isSourceSessionId(sessionId)) throw new Error('Invalid remote conversation address')
        try { parseSourceSessionId(sessionId) }
        catch { throw new Error('Invalid remote conversation address') }
        return { hostId, sessionId }
    }
    if (!value.startsWith('hapi-remote:')) return { hostId: 'local', sessionId: value }
    const separator = value.indexOf(':', 'hapi-remote:'.length)
    if (separator < 0) throw new Error('Invalid remote conversation address')
    let hostId: string, sessionId: string
    try {
        hostId = decodeURIComponent(value.slice('hapi-remote:'.length, separator))
        sessionId = decodeURIComponent(value.slice(separator + 1))
    } catch { throw new Error('Invalid remote conversation address') }
    if (!hostId || !sessionId || hostId === 'local') throw new Error('Invalid remote conversation address')
    return { hostId, sessionId }
}

export interface CanonicalWorkspaceSessionRef {
    readonly hostId: string
    readonly sessionId: string
    readonly source?: Readonly<SourceIdentity>
}

const sessions = new Map<string, CanonicalWorkspaceSessionRef>()
export function parseCanonicalWorkspaceSession(value: string): CanonicalWorkspaceSessionRef {
    const cached = sessions.get(value)
    if (cached) return cached
    const address = parseSessionResourceId(value)
    const source = isSourceSessionId(address.sessionId) ? Object.freeze(parseSourceSessionId(address.sessionId)) : undefined
    const ref = Object.freeze({ ...address, ...(source && { source }) })
    if (sessions.size >= 2048) sessions.delete(sessions.keys().next().value!)
    sessions.set(value, ref)
    return ref
}

export function formatCanonicalWorkspaceSession(ref: { hostId: string; sessionId: string }): string {
    return sessionResourceId(ref.hostId, ref.sessionId)
}

export function canonicalizeWorkspaceSessionId(value: string): string {
    const ref = parseCanonicalWorkspaceSession(value)
    return sessionResourceId(ref.hostId, ref.sessionId)
}

export function tryCanonicalizeWorkspaceSessionId(value: string): string {
    if (!value.startsWith('hapi-remote:') && !value.startsWith('hhpi-route:') && !value.startsWith('hhpi-route@')) return value
    try { return canonicalizeWorkspaceSessionId(value) }
    catch { return value }
}

export function isRemoteWorkspaceSessionId(value: string): boolean {
    return parseCanonicalWorkspaceSession(value).hostId !== 'local'
}
