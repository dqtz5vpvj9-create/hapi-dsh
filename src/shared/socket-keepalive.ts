import WebSocket from 'ws';

/** Browser WebSockets answer protocol pings automatically. */
export function keepSocketAlive(socket: WebSocket): () => void {
    const timer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, 25_000);
    timer.unref?.();
    const stop = () => clearInterval(timer);
    socket.once('close', stop);
    return stop;
}
