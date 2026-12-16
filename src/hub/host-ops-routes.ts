/**
 * Host operational routes:
 * 1. GET  /hapi-dsh/storage/summary — Server-side SQLite & trace storage breakdown.
 * 2. GET  /hapi-dsh/export          — Server-side streaming conversation export (Markdown / JSON).
 * 3. POST /hapi-dsh/debug/cpu-profile  — Load-triggered in-process V8 CPU Profiler for Linux Host.
 * 4. POST /hapi-dsh/debug/heap-profile — Load-triggered in-process V8 Allocation Sampling Profiler.
 * 5. GET  /hapi-dsh/debug/memory       — Instant Host memory snapshot + watchdog status & recent alerts.
 */
import { readdir, stat } from 'node:fs/promises';
import { Session as InspectorSession } from 'node:inspector/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, relative } from 'node:path';
import type { WebServer } from '@deepseek-ai/dsh-host-webserver';
import type { SourceGateway } from '../remote/gateway.ts';
import type { SourceEntry } from '../remote/protocol.ts';
import type { FederationHub } from './federation.ts';
import {
    captureInProcessHeapProfile,
    captureProcessMemorySnapshot,
    createInspectorMutex,
    type HostMemoryWatchdogHandle,
    type InspectorMutex,
} from './memory-profiler.ts';

interface HostOpsOptions {
    readonly webServer: Pick<WebServer, 'register'>;
    readonly reject: (req: IncomingMessage) => number | undefined;
    readonly dataDirectory: string;
    readonly gateway: SourceGateway;
    readonly federation: FederationHub;
    readonly inspectorMutex?: InspectorMutex;
    readonly memoryWatchdog?: HostMemoryWatchdogHandle;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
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

async function walkStorage(root: string, dir: string, out: Array<{ path: string; bytes: number; mtimeMs: number }>, depth = 0): Promise<void> {
    if (depth > 4) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
            await walkStorage(root, full, out, depth + 1);
        } else if (ent.isFile()) {
            const st = await stat(full).catch(() => null);
            if (!st) continue;
            out.push({ path: relative(root, full), bytes: st.size, mtimeMs: Math.round(st.mtimeMs) });
        }
    }
}

function formatEntryMarkdown({ event }: SourceEntry): string {
    const { type, seq, data } = event;
    const role = type === 'user/message' ? 'User' : type === 'assistant/message' ? 'Assistant' : type;
    const content = type === 'user/message' ? data.content : type === 'assistant/message' ? data.message.content : null;
    const text = Array.isArray(content) && content.every(part => part.type === 'text')
        ? content.map(part => part.text).join('\n') : null;
    return `### ${role} (#${seq})\n\n${text ?? JSON.stringify(data, null, 2)}\n\n`;
}

function summarizeCpuProfile(profile: {
    nodes?: Array<{ id: number; callFrame?: { functionName?: string; url?: string; lineNumber?: number } }>;
    samples?: number[];
}): { totalSamples: number; activeSamples: number; topActiveFrames: Array<{ frame: string; samples: number; activeShare: number }> } {
    const nodes = new Map((profile.nodes ?? []).map(n => [n.id, n]));
    const hits = new Map<string, number>();
    const samples = profile.samples ?? [];
    let activeSamples = 0;
    for (const sid of samples) {
        const cf = nodes.get(sid)?.callFrame;
        if (!cf) continue;
        const fn = cf.functionName || '(anonymous)';
        if (fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)') continue;
        activeSamples += 1;
        const url = (cf.url || '(native)').replace(/^file:\/\//, '');
        const shortUrl = url.length > 72 ? `...${url.slice(-69)}` : url;
        const key = `${fn} @ ${shortUrl}:${(cf.lineNumber ?? 0) + 1}`;
        hits.set(key, (hits.get(key) ?? 0) + 1);
    }
    const topActiveFrames = [...hits.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([frame, count]) => ({
            frame,
            samples: count,
            activeShare: activeSamples > 0 ? Number((count / activeSamples).toFixed(3)) : 0,
        }));
    return { totalSamples: samples.length, activeSamples, topActiveFrames };
}

export function mountHostOpsRoutes(options: HostOpsOptions): () => void {
    const { webServer, reject, dataDirectory, gateway, federation } = options;
    const inspectorMutex = options.inspectorMutex ?? createInspectorMutex();
    const memoryWatchdog = options.memoryWatchdog;

    const removers = [
        webServer.register({
            path: '/hapi-dsh/storage/summary',
            kind: 'exact',
            async handler(req, res) {
                const denied = reject(req);
                if (denied !== undefined) { res.writeHead(denied); res.end(); return; }
                if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
                const files: Array<{ path: string; bytes: number; mtimeMs: number }> = [];
                await walkStorage(dataDirectory, dataDirectory, files);
                files.sort((a, b) => b.bytes - a.bytes);
                const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
                const sqliteBytes = files.filter(f => /\.sqlite(?:-wal|-shm)?$/i.test(f.path)).reduce((sum, f) => sum + f.bytes, 0);
                const traceBytes = files.filter(f => f.path.startsWith('traces/')).reduce((sum, f) => sum + f.bytes, 0);
                sendJson(res, 200, {
                    ok: true,
                    totalBytes,
                    sqliteBytes,
                    traceBytes,
                    fileCount: files.length,
                    largestFiles: files.slice(0, 20),
                });
            },
        }),

        webServer.register({
            path: '/hapi-dsh/export',
            kind: 'exact',
            async handler(req, res) {
                const denied = reject(req);
                if (denied !== undefined) { res.writeHead(denied); res.end(); return; }
                if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
                let url: URL;
                try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
                catch { sendJson(res, 400, { ok: false, error: 'Invalid request URL' }); return; }
                const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
                const format = url.searchParams.get('format') === 'json' ? 'json' : 'markdown';
                if (!sessionId) { sendJson(res, 400, { ok: false, error: 'sessionId is required' }); return; }

                const allowAll = () => true;
                const pages: SourceEntry[][] = [];
                const seenCursors = new Set<number>();
                let epoch: string | undefined;
                let before: number | undefined;
                let title = sessionId;
                try {
                    for (let pageNo = 0; pageNo < 200; pageNo++) {
                        if (req.destroyed || res.destroyed) return;
                        const page = await gateway.read({ sessionId, limit: 100, ...(before !== undefined ? { before } : {}), ...(epoch ? { epoch } : {}) }, allowAll, AbortSignal.timeout(15_000));
                        if (epoch !== undefined && epoch !== page.epoch) throw new Error('Source history changed during export.');
                        epoch = page.epoch;
                        if (pageNo === 0 && page.session.title) title = page.session.title;
                        const body = page.entries.filter(row => !page.context.includes(row.event.seq));
                        if (body.length > 0) pages.push(body);
                        if (!page.hasBefore) break;
                        if (page.before === null || seenCursors.has(page.before) || pageNo === 199) {
                            throw new Error('Could not read the complete source history for export.');
                        }
                        seenCursors.add(page.before);
                        before = page.before;
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const status = /not found|unavailable|cannot resolve/i.test(msg) ? 404 : 500;
                    sendJson(res, status, { ok: false, error: msg });
                    return;
                }
                if (req.destroyed || res.destroyed || res.writableEnded) return;

                const safeName = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-64);
                const ext = format === 'json' ? 'json' : 'md';
                res.writeHead(200, {
                    'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
                    'content-disposition': `attachment; filename="session-${safeName}.${ext}"`,
                    'cache-control': 'no-store',
                });
                pages.reverse();
                if (format === 'json') {
                    res.write(`{"sessionId":${JSON.stringify(sessionId)},"title":${JSON.stringify(title)},"entries":[`);
                    let first = true;
                    for (const entries of pages) {
                        for (const entry of entries) {
                            res.write(`${first ? '' : ','}${JSON.stringify(entry)}`);
                            first = false;
                        }
                    }
                    res.end(']}\n');
                } else {
                    res.write(`# ${title}\n\n- Session: \`${sessionId}\`\n\n---\n\n`);
                    for (const entries of pages) {
                        for (const entry of entries) {
                            res.write(formatEntryMarkdown(entry));
                        }
                    }
                    res.end();
                }
            },
        }),

        webServer.register({
            path: '/hapi-dsh/debug/cpu-profile',
            kind: 'exact',
            async handler(req, res) {
                const denied = reject(req);
                if (denied !== undefined) { res.writeHead(denied); res.end(); return; }
                if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
                if (!inspectorMutex.acquire('cpu-profile')) {
                    sendJson(res, 409, { ok: false, error: `Inspector session is busy (${inspectorMutex.currentOwner()}).` });
                    return;
                }
                const session = new InspectorSession();
                let connected = false;
                try {
                    let body: Record<string, unknown>;
                    try { body = await readJsonBody(req); }
                    catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        sendJson(res, msg === 'Body too large' ? 413 : 400, { ok: false, error: msg });
                        return;
                    }
                    const action = typeof body.action === 'string' ? body.action : 'localCatalog';
                    let windowMs = 800;
                    if (action === 'window') {
                        if (body.ms !== undefined) {
                            const rawMs = typeof body.ms === 'number' ? body.ms : Number(body.ms);
                            if (!Number.isFinite(rawMs)) {
                                sendJson(res, 400, { ok: false, error: 'Invalid ms parameter' });
                                return;
                            }
                            windowMs = Math.max(100, Math.min(5_000, Math.round(rawMs)));
                        }
                    }
                    let readLimit = 30;
                    if (action === 'localRead') {
                        if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
                            sendJson(res, 400, { ok: false, error: 'sessionId is required for localRead' });
                            return;
                        }
                        if (body.limit !== undefined) {
                            const rawLimit = typeof body.limit === 'number' ? body.limit : Number(body.limit);
                            if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 1000) {
                                sendJson(res, 400, { ok: false, error: 'Invalid limit parameter' });
                                return;
                            }
                            readLimit = Math.round(rawLimit);
                        }
                    }
                    if (!['localCatalog', 'localRead', 'machines', 'window'].includes(action)) {
                        sendJson(res, 400, { ok: false, error: `Unsupported profile action "${action}"` });
                        return;
                    }
                    const t0 = performance.now();
                    let actionResult: Record<string, unknown> = {};
                    session.connect();
                    connected = true;
                    await session.post('Profiler.enable');
                    await session.post('Profiler.setSamplingInterval', { interval: 200 });
                    await session.post('Profiler.start');

                    if (action === 'localCatalog') {
                        const cat = await gateway.catalog(() => true, AbortSignal.timeout(20_000));
                        actionResult = { sessions: cat.sessions.length, sources: cat.sources.length };
                    } else if (action === 'localRead') {
                        const page = await gateway.read({ sessionId: String(body.sessionId), limit: readLimit }, () => true, AbortSignal.timeout(20_000));
                        actionResult = { entries: page.entries.length, hasOlder: page.hasBefore };
                    } else if (action === 'machines') {
                        const list = federation.listMachines();
                        actionResult = { machines: list.length };
                    } else {
                        await new Promise<void>(resolve => {
                            const timer = setTimeout(resolve, windowMs);
                            timer.unref();
                        });
                        actionResult = { windowMs };
                    }

                    const stopped = await session.post('Profiler.stop') as { profile: { nodes?: Array<{ id: number; callFrame?: { functionName?: string; url?: string; lineNumber?: number } }>; samples?: number[] } };
                    const durationMs = Math.round(performance.now() - t0);
                    const summary = summarizeCpuProfile(stopped.profile);
                    sendJson(res, 200, {
                        ok: true,
                        surface: 'linux-host',
                        pid: process.pid,
                        action,
                        durationMs,
                        actionResult,
                        ...summary,
                    });
                } catch (err) {
                    sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
                } finally {
                    if (connected) {
                        await session.post('Profiler.disable').catch(() => undefined);
                        try { session.disconnect(); } catch { /* ignore */ }
                    }
                    inspectorMutex.release('cpu-profile');
                }
            },
        }),

        webServer.register({
            path: '/hapi-dsh/debug/heap-profile',
            kind: 'exact',
            async handler(req, res) {
                const denied = reject(req);
                if (denied !== undefined) { res.writeHead(denied); res.end(); return; }
                if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
                let body: Record<string, unknown>;
                try { body = await readJsonBody(req); }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, msg === 'Body too large' ? 413 : 400, { ok: false, error: msg });
                    return;
                }
                const action = typeof body.action === 'string' ? body.action : 'window';
                if (!['localCatalog', 'localRead', 'machines', 'window'].includes(action)) {
                    sendJson(res, 400, { ok: false, error: `Unsupported heap profile action "${action}"` });
                    return;
                }
                let windowMs = 1500;
                if (body.ms !== undefined) {
                    const rawMs = typeof body.ms === 'number' ? body.ms : Number(body.ms);
                    if (!Number.isFinite(rawMs)) {
                        sendJson(res, 400, { ok: false, error: 'Invalid ms parameter' });
                        return;
                    }
                    windowMs = Math.max(100, Math.min(10_000, Math.round(rawMs)));
                }
                let samplingInterval = 131_072;
                if (body.samplingInterval !== undefined) {
                    const rawInt = typeof body.samplingInterval === 'number' ? body.samplingInterval : Number(body.samplingInterval);
                    if (!Number.isFinite(rawInt)) {
                        sendJson(res, 400, { ok: false, error: 'Invalid samplingInterval parameter' });
                        return;
                    }
                    samplingInterval = Math.max(16_384, Math.min(4 * 1024 * 1024, Math.round(rawInt)));
                }
                let readLimit = 30;
                if (action === 'localRead') {
                    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
                        sendJson(res, 400, { ok: false, error: 'sessionId is required for localRead' });
                        return;
                    }
                    if (body.limit !== undefined) {
                        const rawLimit = typeof body.limit === 'number' ? body.limit : Number(body.limit);
                        if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 1000) {
                            sendJson(res, 400, { ok: false, error: 'Invalid limit parameter' });
                            return;
                        }
                        readLimit = Math.round(rawLimit);
                    }
                }
                if (inspectorMutex.currentOwner() !== null) {
                    sendJson(res, 409, { ok: false, error: `Inspector session is busy (${inspectorMutex.currentOwner()}).` });
                    return;
                }
                let actionResult: Record<string, unknown> = {};
                try {
                    const result = await captureInProcessHeapProfile({
                        mutex: inspectorMutex,
                        owner: 'heap-profile',
                        samplingInterval,
                        async runWorkload() {
                            if (action === 'localCatalog') {
                                const cat = await gateway.catalog(() => true, AbortSignal.timeout(20_000));
                                actionResult = { sessions: cat.sessions.length, sources: cat.sources.length };
                            } else if (action === 'localRead') {
                                const page = await gateway.read({ sessionId: String(body.sessionId), limit: readLimit }, () => true, AbortSignal.timeout(20_000));
                                actionResult = { entries: page.entries.length, hasOlder: page.hasBefore };
                            } else if (action === 'machines') {
                                const list = federation.listMachines();
                                actionResult = { machines: list.length };
                            } else {
                                await new Promise<void>(resolve => {
                                    const timer = setTimeout(resolve, windowMs);
                                    timer.unref();
                                });
                                actionResult = { windowMs };
                            }
                        },
                    });
                    sendJson(res, 200, { ...result, action, actionResult });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    sendJson(res, msg.includes('already in use') ? 409 : 500, { ok: false, error: msg });
                }
            },
        }),

        webServer.register({
            path: '/hapi-dsh/debug/memory',
            kind: 'exact',
            async handler(req, res) {
                const denied = reject(req);
                if (denied !== undefined) { res.writeHead(denied); res.end(); return; }
                if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
                if (memoryWatchdog) {
                    sendJson(res, 200, { ok: true, surface: 'linux-host', ...memoryWatchdog.getStatus() });
                    return;
                }
                sendJson(res, 200, {
                    ok: true,
                    surface: 'linux-host',
                    pid: process.pid,
                    uptimeSec: Math.round(process.uptime()),
                    memory: captureProcessMemorySnapshot(),
                    recentAlerts: [],
                });
            },
        }),
    ];

    return () => {
        for (const remove of removers.reverse()) remove();
    };
}
