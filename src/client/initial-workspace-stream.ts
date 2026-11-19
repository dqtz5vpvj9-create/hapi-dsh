import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import { parseRemoteStreamClientMessage, type RemoteStreamClientMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol'

/** Let an explicit pane bind its Session before the official Workspace restore policy starts. */
export function deferInitialWorkspaceStream(socket: ConnectionWebSocket, ready: Promise<void>, signal: AbortSignal): ConnectionWebSocket {
    let waiting = true
    const pending = new Map<string, string>()
    const finish = (flush: boolean): void => {
        if (!waiting) return
        waiting = false
        socket.removeEventListener('close', discard)
        signal.removeEventListener('abort', resume)
        try {
            if (flush && socket.readyState === 1) for (const message of pending.values()) socket.send(message)
        } finally { pending.clear() }
    }
    const discard = (): void => finish(false)
    const resume = (): void => finish(true)
    socket.addEventListener('close', discard, { once: true })
    signal.addEventListener('abort', resume, { once: true })
    if (signal.aborted) resume()
    void ready.then(resume, resume)
    return {
        get readyState() { return socket.readyState },
        send(message) {
            if (waiting) {
                let frame: RemoteStreamClientMessage
                try { frame = parseRemoteStreamClientMessage(message) } catch { socket.send(message); return }
                if (frame.type === 'open' && frame.endpoint === 'workspace/follow') {
                    pending.set(frame.streamId, message)
                    return
                }
                if (frame.type === 'cancel' && pending.delete(frame.streamId)) return
            }
            socket.send(message)
        },
        close(code, reason) { discard(); socket.close(code, reason) },
        addEventListener: socket.addEventListener.bind(socket),
        removeEventListener: socket.removeEventListener.bind(socket),
    }
}
