import { buildSessionHeader, checkSessionLog, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/** In-memory event fixtures have no persistence or registered state keys. */
export function newTestSessionData(id: SessionId): ArraySessionData {
    const log = checkSessionLog(id, buildSessionHeader(id), [], undefined, 'snapshot')
    const service = new Proxy({} as SessionDataService, {
        get(_, key) { throw new Error(`Test session requires a real sessionData service for ${String(key)}`) }
    })
    return new ArraySessionData(log, service)
}

export function newTestSession(id: SessionId): Session {
    return Session.fromData(newTestSessionData(id), { mode: 'create' })
}
