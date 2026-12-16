import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import { MAX_FRAME_BYTES, TUNNEL_WINDOW_FRAMES, encodeDataFrame, parseDataFrame, parseFrame, type DataLane, type FederationFrame } from './protocol.ts';

export interface TunnelDataWindow {
    push(id: string, lane: DataLane, data: Buffer, binary?: boolean): Promise<void>;
    flush(): Promise<void>;
}

export function bytes(data: RawData): Buffer {
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
}

/** A failed endpoint write belongs to its socket channel. The multiplexer still
 * acknowledges the frame so sibling channels can keep using the connection. */
export async function deliverSocketData(socket: WebSocket | undefined, frame: Extract<FederationFrame, { type: 'data' }>): Promise<void> {
    if (socket?.readyState !== WebSocket.OPEN) return;
    try {
        await new Promise<void>((resolve, reject) => socket.send(frame.data, { binary: frame.binary === true },
            error => error ? reject(error) : resolve()));
    } catch { socket.terminate(); } // The channel's close handler drains its queue and sends ws-close.
}

/** Per-channel ordered receive chains + sliding-window acknowledgments prevent
 * head-of-line blocking across channels while bounding per-channel memory. */
export class Tunnel {
    private readonly pending = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    private readonly receiveChains = new Map<string, Promise<void>>();
    private closed = false;
    private alive = true;
    private readonly heartbeat: ReturnType<typeof setInterval>;

    constructor(readonly socket: WebSocket, private readonly receive: (frame: FederationFrame) => Promise<void> | void, private readonly ended: () => void) {
        socket.on('message', (data, binary) => {
            let frame: FederationFrame;
            try {
                const buf = bytes(data);
                frame = binary ? parseDataFrame(buf) : parseFrame(buf.toString('utf8'));
            } catch { this.close(1002); return; }
            if (frame.type === 'ack') {
                const waiter = this.pending.get(frame.ticket);
                if (waiter) { clearTimeout(waiter.timer); this.pending.delete(frame.ticket); waiter.resolve(); }
                return;
            }
            const chainKey = 'id' in frame ? frame.id : '__control__';
            const controlBarrier = chainKey !== '__control__' ? this.receiveChains.get('__control__') : undefined;
            const prev = this.receiveChains.get(chainKey) ?? Promise.resolve();
            const base = controlBarrier ? Promise.all([controlBarrier, prev]).then(() => {}) : prev;
            const next = base.then(async () => {
                if (this.closed) return;
                await this.receive(frame);
                if (frame.type === 'data') await this.send({ type: 'ack', ticket: frame.ticket });
            }).catch(() => this.close(1011));
            const tracked = next.finally(() => {
                if (this.receiveChains.get(chainKey) === tracked) this.receiveChains.delete(chainKey);
            });
            this.receiveChains.set(chainKey, tracked);
        });
        socket.on('pong', () => { this.alive = true; });
        socket.on('error', () => this.close(1011));
        socket.on('close', () => this.finish());
        this.heartbeat = setInterval(() => {
            if (!this.alive) { socket.terminate(); this.finish(); return; }
            this.alive = false;
            if (socket.readyState === WebSocket.OPEN) socket.ping();
        }, 15_000);
        this.heartbeat.unref();
    }

    get isOpen(): boolean { return !this.closed && this.socket.readyState === WebSocket.OPEN; }

    async send(frame: FederationFrame): Promise<void> {
        if (!this.isOpen) throw new Error('Runner connection is unavailable');
        if (frame.type === 'data') {
            const payload = encodeDataFrame(frame);
            if (payload.byteLength > MAX_FRAME_BYTES || this.socket.bufferedAmount > MAX_FRAME_BYTES) {
                throw new Error('Runner transport buffer limit exceeded');
            }
            await new Promise<void>((resolve, reject) => this.socket.send(payload, { binary: true }, (error) => error ? reject(error) : resolve()));
            return;
        }
        const text = JSON.stringify(frame);
        if (Buffer.byteLength(text) > MAX_FRAME_BYTES || this.socket.bufferedAmount > MAX_FRAME_BYTES) {
            throw new Error('Runner transport buffer limit exceeded');
        }
        await new Promise<void>((resolve, reject) => this.socket.send(text, (error) => error ? reject(error) : resolve()));
    }

    private enqueueData(id: string, lane: DataLane, data: Buffer, binary?: boolean): { sent: Promise<void>; acked: Promise<void> } {
        const ticket = randomUUID();
        let settle!: () => void;
        let reject!: (error: Error) => void;
        const acknowledged = new Promise<void>((resolve, fail) => { settle = resolve; reject = fail; });
        const timer = setTimeout(() => {
            this.pending.delete(ticket);
            reject(new Error('Runner transport acknowledgment timed out'));
        }, 60_000);
        timer.unref();
        this.pending.set(ticket, { resolve: settle, reject, timer });
        const sent = this.send({ type: 'data', id, lane, data, ticket, ...(binary === undefined ? {} : { binary }) });
        const acked = Promise.all([sent, acknowledged]).then(() => {}, (err) => {
            clearTimeout(timer);
            this.pending.delete(ticket);
            throw err;
        }).then(() => {
            clearTimeout(timer);
            this.pending.delete(ticket);
        });
        return { sent, acked };
    }

    async sendData(id: string, lane: DataLane, data: Buffer, binary?: boolean): Promise<void> {
        const { acked } = this.enqueueData(id, lane, data, binary);
        await acked;
    }

    createDataWindow(maxInFlight = TUNNEL_WINDOW_FRAMES): TunnelDataWindow {
        const limit = Math.max(1, maxInFlight);
        const inFlight = new Set<Promise<void>>();
        let firstError: unknown;
        return {
            push: async (id, lane, data, binary) => {
                if (firstError !== undefined) throw firstError;
                while (inFlight.size >= limit) {
                    await Promise.race(inFlight);
                    if (firstError !== undefined) throw firstError;
                }
                const { sent, acked } = this.enqueueData(id, lane, data, binary);
                const tracked = acked.catch((err) => {
                    if (firstError === undefined) firstError = err;
                }).finally(() => {
                    inFlight.delete(tracked);
                });
                inFlight.add(tracked);
                await sent;
                if (firstError !== undefined) throw firstError;
            },
            flush: async () => {
                if (inFlight.size > 0) await Promise.all([...inFlight]);
                if (firstError !== undefined) throw firstError;
            },
        };
    }

    close(code = 1000): void {
        if (this.closed) return;
        if (this.socket.readyState === WebSocket.OPEN) this.socket.close(code);
        else this.socket.terminate();
        this.finish();
    }

    private finish(): void {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.heartbeat);
        for (const waiter of this.pending.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error('Runner disconnected; operation delivery is not retried'));
        }
        this.pending.clear();
        this.receiveChains.clear();
        this.ended();
    }
}
