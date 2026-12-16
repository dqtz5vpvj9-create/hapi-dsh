/**
 * Event-driven zero-sleep Test Turn Gate routes for deterministic E2E testing.
 *
 * Allows an authenticated E2E harness (Web or Android) to allocate an ephemeral
 * gate, have a test turn execute `test-gate-client.mjs <gateId> <token> <port>`,
 * receive an immediate push notification when the turn enters the gate, and
 * release (or let cancel abort) the held process with 0ms sleep and 0 polling.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebServer } from '@deepseek-ai/dsh-host-webserver';

interface GateRecord {
    readonly id: string;
    readonly token: string;
    readonly createdAt: number;
    readonly label: string;
    entered: boolean;
    released: boolean;
    aborted: boolean;
    output: string;
    readonly enteredWaiters: Set<() => void>;
    readonly releaseWaiters: Set<(output: string) => void>;
    readonly abortedWaiters: Set<() => void>;
    readonly cleanup: AbortController;
    readonly ttlTimer: ReturnType<typeof setTimeout>;
}

function tokenMatches(expected: string, actual: string): boolean {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(actual, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

const MAX_GATES = 128;
const GATE_TTL_MS = 120_000;

function isLoopback(req: IncomingMessage): boolean {
    const addr = req.socket.remoteAddress ?? '';
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

async function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) throw new Error('Body too large');
        chunks.push(buf);
    }
    if (!chunks.length) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
}

export function mountTestTurnGateRoutes(
    webServer: Pick<WebServer, 'register'>,
    reject: (req: IncomingMessage) => number | undefined,
    port: number,
): () => void {
    const gates = new Map<string, GateRecord>();

    const disposeGate = (id: string): void => {
        const gate = gates.get(id);
        if (!gate) return;
        gates.delete(id);
        clearTimeout(gate.ttlTimer);
        gate.cleanup.abort();
        for (const fn of gate.releaseWaiters) fn(gate.output || 'GATE_DISPOSED');
        gate.releaseWaiters.clear();
        for (const fn of gate.enteredWaiters) fn();
        gate.enteredWaiters.clear();
        for (const fn of gate.abortedWaiters) fn();
        gate.abortedWaiters.clear();
    };

    const remove = webServer.register({
        path: '/hapi-dsh/test-gate',
        kind: 'prefix',
        async handler(req, res) {
            let url: URL;
            try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
            catch { sendJson(res, 400, { ok: false, error: 'Invalid request URL' }); return; }
            const subPath = url.pathname.replace(/^\/hapi-dsh\/test-gate\/?/, '');
            const segments = subPath.split('/').filter(Boolean);

            // 1. Hold endpoint called by test-gate-client.mjs from localhost with exact ephemeral token
            if (segments.length === 2 && segments[1] === 'hold') {
                if (req.method !== 'GET' && req.method !== 'POST') {
                    res.writeHead(405, { allow: 'GET, POST' }); res.end(); return;
                }
                const gate = gates.get(segments[0]!);
                const token = url.searchParams.get('token') ?? '';
                if (!gate || !tokenMatches(gate.token, token) || !isLoopback(req)) {
                    sendJson(res, 403, { ok: false, error: 'Invalid gate token or non-loopback caller' });
                    return;
                }
                gate.entered = true;
                for (const wake of gate.enteredWaiters) wake();
                gate.enteredWaiters.clear();

                if (gate.released) {
                    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(gate.output);
                    return;
                }

                await new Promise<void>(resolve => {
                    let done = false;
                    const finish = (output?: string): void => {
                        if (done) return;
                        done = true;
                        gate.releaseWaiters.delete(onRelease);
                        req.off('close', onClose);
                        res.off('close', onClose);
                        gate.cleanup.signal.removeEventListener('abort', onAbort);
                        if (output !== undefined && !res.writableEnded) {
                            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                            res.end(output);
                        }
                        resolve();
                    };
                    const onRelease = (output: string): void => finish(output);
                    const onAbort = (): void => finish('GATE_TTL_EXPIRED');
                    const onClose = (): void => {
                        if (!gate.released) {
                            gate.aborted = true;
                            for (const wake of gate.abortedWaiters) wake();
                            gate.abortedWaiters.clear();
                        }
                        finish();
                    };
                    gate.releaseWaiters.add(onRelease);
                    req.once('close', onClose);
                    res.once('close', onClose);
                    gate.cleanup.signal.addEventListener('abort', onAbort, { once: true });
                });
                return;
            }

            // All control endpoints require normal authenticated Host session
            const denied = reject(req);
            if (denied !== undefined) { res.writeHead(denied); res.end(); return; }

            if (segments.length === 1 && segments[0] === 'create') {
                if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
                const body: Record<string, unknown> = await readJsonBody(req).catch(() => ({}));
                if (gates.size >= MAX_GATES) {
                    const oldest = gates.keys().next().value;
                    if (oldest) disposeGate(oldest);
                }
                const gateId = randomUUID().slice(0, 12);
                const token = randomBytes(16).toString('hex');
                const cleanup = new AbortController();
                const ttlTimer = setTimeout(() => disposeGate(gateId), GATE_TTL_MS);
                ttlTimer.unref();
                const gate: GateRecord = {
                    id: gateId,
                    token,
                    createdAt: Date.now(),
                    label: typeof body.label === 'string' ? body.label.slice(0, 80) : 'e2e',
                    entered: false,
                    released: false,
                    aborted: false,
                    output: '',
                    enteredWaiters: new Set(),
                    releaseWaiters: new Set(),
                    abortedWaiters: new Set(),
                    cleanup,
                    ttlTimer,
                };
                gates.set(gateId, gate);
                const command = `node /mnt/cache/src/hapi-dsh/scripts/test-gate-client.mjs ${gateId} ${token} ${port}`;
                sendJson(res, 200, {
                    ok: true,
                    gateId,
                    token,
                    port,
                    command,
                    holdUrl: `http://127.0.0.1:${port}/hapi-dsh/test-gate/${gateId}/hold?token=${token}`,
                });
                return;
            }

            if (segments.length === 2) {
                const [gateId, action] = segments;
                const gate = gates.get(gateId!);
                if (!gate) { sendJson(res, 404, { ok: false, error: `Unknown gate ${gateId}` }); return; }

                if (action === 'status') {
                    sendJson(res, 200, {
                        ok: true,
                        gateId: gate.id,
                        entered: gate.entered,
                        released: gate.released,
                        aborted: gate.aborted,
                    });
                    return;
                }

                if (action === 'wait-entered') {
                    const body: Record<string, unknown> = req.method === 'POST' ? await readJsonBody(req).catch(() => ({})) : {};
                    const rawTimeout = body.timeoutMs === undefined ? 45_000 : Number(body.timeoutMs);
                    if (!Number.isFinite(rawTimeout)) {
                        sendJson(res, 400, { ok: false, error: 'Invalid timeoutMs parameter' });
                        return;
                    }
                    const timeoutMs = Math.max(500, Math.min(90_000, Math.round(rawTimeout)));
                    if (!gate.entered) {
                        const timedOut = await new Promise<boolean>(resolve => {
                            let done = false;
                            const finish = (timedOutValue: boolean): void => {
                                if (done) return;
                                done = true;
                                cleanupWait();
                                resolve(timedOutValue);
                            };
                            const onEnter = (): void => finish(false);
                            const onTimeout = (): void => finish(true);
                            const onReqClose = (): void => finish(true);
                            const waitTimer = setTimeout(onTimeout, timeoutMs);
                            waitTimer.unref();
                            const cleanupWait = (): void => {
                                clearTimeout(waitTimer);
                                gate.enteredWaiters.delete(onEnter);
                                req.off('close', onReqClose);
                                gate.cleanup.signal.removeEventListener('abort', onTimeout);
                            };
                            gate.enteredWaiters.add(onEnter);
                            req.once('close', onReqClose);
                            gate.cleanup.signal.addEventListener('abort', onTimeout, { once: true });
                        });
                        if (timedOut && !gate.entered) {
                            sendJson(res, 408, { ok: false, gateId: gate.id, entered: false, error: `Timed out after ${timeoutMs}ms waiting for gate entry` });
                            return;
                        }
                    }
                    sendJson(res, 200, {
                        ok: true,
                        gateId: gate.id,
                        entered: gate.entered,
                        released: gate.released,
                        aborted: gate.aborted,
                    });
                    return;
                }

                if (action === 'release') {
                    const body: Record<string, unknown> = req.method === 'POST' ? await readJsonBody(req).catch(() => ({})) : {};
                    const output = typeof body.output === 'string' && body.output.trim()
                        ? body.output
                        : `GATE_RELEASED_${gate.id}`;
                    gate.released = true;
                    gate.output = output;
                    for (const wake of gate.releaseWaiters) wake(output);
                    gate.releaseWaiters.clear();
                    sendJson(res, 200, {
                        ok: true,
                        gateId: gate.id,
                        entered: gate.entered,
                        released: true,
                        output,
                    });
                    return;
                }
            }

            sendJson(res, 404, { ok: false, error: 'Not found' });
        },
    });

    return () => {
        for (const id of [...gates.keys()]) disposeGate(id);
        remove();
    };
}
