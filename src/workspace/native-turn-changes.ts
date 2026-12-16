import { randomInt } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-client-connection'
import * as workspaceChanges from '@deepseek-ai/dsh-workspace-changes'
import { NativeTurnChanges } from '@dsh-remote/native-runtime/remote/turn-changes'

/** Isolate native turn events from ordinary session persistence, execution and notifications.
 * The official plugin owns all Git operations, temporary objects and diff computation. */
export function nativeTurnChanges(host: Context) {
    const subprocess = host.get('subprocess')
    if (!subprocess) return
    const scope = new Context()
    scope.provide('subprocess', subprocess)
    workspaceChanges.apply(scope, workspaceChanges.Config({} as workspaceChanges.Config))
    const records = new Map<number, { id: string; pluginId: SessionId; turn: number }>()
    const tracker = new NativeTurnChanges(source => {
        // One native capture owns one private plugin session. Public coordinates are
        // unique across Host restarts and cannot alias a rewritten transcript.
        const seq = randomInt(1, 2 ** 47)
        const pluginId = `${source.id}/changes/${seq}` as SessionId
        let announced = false, disposed = false
        const session = {
            id: pluginId, header: { cwd: source.cwd },
            append(type: string) {
                if (type === 'workspace/changes') announced = true
                return { seq }
            },
        } as unknown as Session
        scope.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } } as never)
        return {
            // Wait for the same pre-mutation barrier as a DSH file tool.
            async ready() {
                await scope.waterfall('tools/pre-execute', { agent: { session } } as never, async () => undefined as never)
            },
            async finish(turn, resultSeq) {
                // A native tool result is the plugin's evidence of a potentially mutating turn.
                // No native command, output or prompt is copied into this private session.
                scope.emit('session/event', session, { type: 'tool/result', seq: resultSeq, data: { turn: 1 } } as never)
                await scope.parallel('agent/turn-stopping', { agent: { session }, turn: 1 } as never)
                if (disposed || !announced) return
                const summary = scope.workspaceChanges.summary(pluginId, seq)
                if (!summary?.total) return
                records.set(seq, { id: source.id, pluginId, turn })
                const { total, added, deleted } = summary
                return { seq, total, added, deleted }
            },
            dispose() {
                disposed = true
                records.delete(seq)
                scope.emit('session/disposed', session)
            },
        }
    })
    async function read(request: Request): Promise<Response> {
        const url = new URL(request.url)
        const id = url.searchParams.get('sessionId')
        const seq = Number(url.searchParams.get('seq'))
        const target = records.get(seq)
        const missing = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
        if (!target || target.id !== id) return missing()
        const summary = scope.workspaceChanges.summary(target.pluginId, seq)
        if (!summary) return missing()
        const { files, total, added, deleted } = summary
        const headers = { 'cache-control': 'no-store' }
        if (url.pathname.endsWith('/changes.summary')) return Response.json({ turn: target.turn, files, total, added, deleted }, { headers })
        const index = Number(url.searchParams.get('index') ?? -1)
        if (!Number.isSafeInteger(index) || !files[index]) return missing()
        try {
            const diff = await scope.workspaceChanges.diff(target.pluginId, seq, index, request.signal)
            return diff && records.get(seq) === target ? Response.json(diff, { headers }) : missing()
        } catch {
            request.signal.throwIfAborted()
            return missing()
        }
    }
    host.effect(() => async () => { tracker.dispose(); await scope.fiber.dispose() })
    return { tracker, read }
}

export function installNativeTurnChanges(host: Context) {
    const changes = nativeTurnChanges(host)
    if (!changes) return
    host.inject(['connection'], owner => {
        for (const path of ['/api/hhpi/changes.summary', '/api/hhpi/changes.diff']) {
            owner.effect(() => owner.connection.fetch.register({
                path, methods: ['GET'], requestBody: 'buffered', fetch: changes.read,
            }), 'hhpi: owner-only native workspace review')
        }
    })
    return changes.tracker
}
