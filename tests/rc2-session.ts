import { buildSessionHeader, checkSessionLog, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/** In-memory event fixtures have no persistence or registered state keys. */
export function newTestSession(id: SessionId): Session {
    const log = checkSessionLog(id, buildSessionHeader(id), [], undefined, 'snapshot')
    const service = new Proxy({} as SessionDataService, {
        get(_, key) { throw new Error(`Test session requires a real sessionData service for ${String(key)}`) }
    })
    return Session.fromData(new ArraySessionData(log, service), { mode: 'create' })
}
