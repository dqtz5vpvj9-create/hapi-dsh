import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { errorMonitor } from 'node:events';
import { STATUS_CODES } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { WebResourceRoute, WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver';
import { isStaticTracePath, isTraceSink, traceApiEndpoint, type CausalDiagnosis, type CausalIdentity, type CausalTraceSpan } from '../causal-trace.ts';
import { getTopAllocatorHint } from './memory-profiler.ts';
import type { CausalTraceLedger } from './trace-ledger.ts';
import {
    OnlineTailDetector,
    parseServerTiming,
    simplexAttribution,
    type ServerTimingPayload,
} from '@dsh-remote/native-runtime/shared/gradient-telemetry';

const MAX_DURATION_MS = 86_400_000;
const REQUEST_HEAP_SPIKE_MB = Math.max(16, Number(process.env.HAPI_REQ_HEAP_SPIKE_MB || 64));
const MiB = 1024 * 1024;
const hostTailDetector = new OnlineTailDetector();
type Route = WebRoute | WebResourceRoute;
type Fallback = WebRoute['handler'] | Pick<WebResourceRoute, 'resource'>;
type TraceServer = Pick<Context['webServer'], 'register' | 'registerUpgrade'>
    & Partial<Pick<Context['webServer'], 'registerFallback'>>;

export interface GatewayTraceEvent {
    method: string;
    sourceId?: string;
    sessionId?: string;
    nativeMethod?: string;
    durationMs: number;
    startedAt?: number;
    target?: string;
    ok?: boolean;
    status?: string;
    code?: string;
    error?: unknown;
    errorMessage?: string;
    detail?: Record<string, unknown>;
}

export interface HostRequestTraceContext {
    clientInstanceId?: string;
    runId?: string;
    parentTraceId?: string;
}

const hostRequestTraceContext = new AsyncLocalStorage<HostRequestTraceContext>();

export function currentHostRequestTraceContext(): HostRequestTraceContext | undefined {
    return hostRequestTraceContext.getStore();
}

function readRequestHeader(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const getFn = Reflect.get(headers, 'get');
    if (typeof getFn === 'function') {
        try {
            const val = Reflect.apply(getFn, headers, [name]);
            if (typeof val === 'string') return val.trim();
        } catch { /* ignore */ }
    }
    const raw = Reflect.get(headers, name) ?? Reflect.get(headers, name.toLowerCase());
    if (typeof raw === 'string') return raw.trim();
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim();
    return undefined;
}

function cleanAttributionToken(raw: string | undefined, maxLen: number): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    return trimmed.length >= 1 && trimmed.length <= maxLen ? trimmed : undefined;
}

function extractParentTraceId(traceparent: string | undefined): string | undefined {
    if (!traceparent) return undefined;
    const match = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(traceparent.trim());
    if (!match) return undefined;
    const traceId = match[1]!.toLowerCase();
    return /^0{32}$/.test(traceId) ? undefined : traceId;
}

function extractRequestTraceContext(request: unknown): HostRequestTraceContext | undefined {
    if (!request || typeof request !== 'object') return undefined;
    let headers: unknown;
    try { headers = Reflect.get(request, 'headers'); } catch { return undefined; }
    const clientInstanceId = cleanAttributionToken(readRequestHeader(headers, 'x-hapi-client-instance'), 128);
    const runId = cleanAttributionToken(readRequestHeader(headers, 'x-hapi-run-id'), 128);
    const parentTraceId = extractParentTraceId(readRequestHeader(headers, 'traceparent'));
    if (!clientInstanceId && !runId && !parentTraceId) return undefined;
    return {
        ...(clientInstanceId ? { clientInstanceId } : {}),
        ...(runId ? { runId } : {}),
        ...(parentTraceId ? { parentTraceId } : {}),
    };
}

function runWithRequestTraceContext<T>(reqCtx: HostRequestTraceContext | undefined, fn: () => T): T {
    return reqCtx ? hostRequestTraceContext.run(reqCtx, fn) : fn();
}

function buildInheritedIdentity(
    inherited?: HostRequestTraceContext,
    explicit?: HostRequestTraceContext,
): CausalIdentity | undefined {
    const clientInstanceId = explicit?.clientInstanceId ?? inherited?.clientInstanceId;
    const runId = explicit?.runId ?? inherited?.runId;
    const parentTraceId = explicit?.parentTraceId ?? inherited?.parentTraceId;
    if (!clientInstanceId && !runId && !parentTraceId) return undefined;
    return {
        ...(clientInstanceId ? { clientInstanceId } : {}),
        ...(runId ? { runId } : {}),
        ...(parentTraceId ? { parentTraceId } : {}),
    };
}

interface HostTrace {
    action: 'http' | 'ws' | 'rpc';
    method: string;
    target: string;
    sessionId?: string | undefined;
    identity?: HostRequestTraceContext | undefined;
    startedAt: number;
    durationMs: number;
    ok: boolean;
    code?: string | undefined;
    errorMessage?: string | undefined;
    serverTiming?: ServerTimingPayload | undefined;
    heapDeltaMB?: number | undefined;
    rssMB?: number | undefined;
    heapUsedMB?: number | undefined;
    nativeGapMB?: number | undefined;
    topAllocator?: string | undefined;
}

export interface HostTraceMiddlewareOptions {
    getTopAllocatorHint?: () => string | undefined;
    onMemoryAllocSpike?: () => void;
}

function pathname(url: string | undefined, fallback: string): string {
    try { return url ? new URL(url, 'http://host.invalid').pathname : fallback; }
    catch { return fallback; }
}

function skipped(path: string): boolean {
    return isStaticTracePath(path) || isTraceSink(traceApiEndpoint(path) ?? '');
}

function messageOf(error: unknown): string | undefined {
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object') {
        try {
            const message = Reflect.get(error, 'message');
            if (typeof message === 'string') return message;
        } catch { /* Diagnostics should not interfere with error propagation. */ }
    }
}

function buildHostDiagnosis(durationMs: number, surp: number, outlier: boolean, st?: ServerTimingPayload): CausalDiagnosis | undefined {
    const hasTiming = st && (st.cpuMs !== undefined || st.dbMs !== undefined || st.rpcMs !== undefined || st.proxyMs !== undefined || st.lagMs !== undefined);
    if (!hasTiming && !outlier && surp <= 0) return undefined;
    const attr = simplexAttribution({
        netProxy: st?.proxyMs,
        loopLag: st?.lagMs,
        cpuSelf: st?.cpuMs,
        dbIo: st?.dbMs,
        childRpc: st?.rpcMs,
    }, durationMs);
    const maxSerial = st?.maxSerialRpc ?? 0;
    const slope = st?.slope ?? 0;
    const anomalyKind = (st?.outlier && (slope >= 0.9 || maxSerial > 1))
        ? `SCALING_OR_SERIAL_AMPLIFICATION${st?.topRpcMethod ? ':' + st.topRpcMethod : ''}`
        : outlier
            ? `TAIL_OUTLIER:${attr.dominant}`
            : undefined;
    return {
        ...(anomalyKind ? { anomalyKind } : {}),
        dominant: attr.dominant,
        dominantShare: attr.dominantShare,
        concentration: attr.concentration,
        shares: attr.shares,
        surprisal: Math.max(surp, st?.surprisal ?? 0),
        ...(st?.slope !== undefined ? { complexitySlope: st.slope } : {}),
        ...(st?.proxyMs !== undefined ? { proxyMs: st.proxyMs } : {}),
        ...(st?.lagMs !== undefined ? { lagMs: st.lagMs } : {}),
        ...(st?.cpuMs !== undefined ? { cpuMs: st.cpuMs } : {}),
        ...(st?.eluRatio !== undefined ? { eluRatio: st.eluRatio } : {}),
        ...(st?.dbMs !== undefined ? { dbMs: st.dbMs } : {}),
        ...(st?.dbQueries !== undefined ? { dbQueries: st.dbQueries } : {}),
        ...(st?.dbWriteTx !== undefined ? { dbWriteTx: st.dbWriteTx } : {}),
        ...(st?.rpcMs !== undefined ? { rpcMs: st.rpcMs } : {}),
        ...(st?.rpcCount !== undefined ? { rpcCount: st.rpcCount } : {}),
        ...(st?.maxSerialRpc !== undefined ? { maxSerialRpc: st.maxSerialRpc } : {}),
        ...(st?.topRpcMethod ? { topRpcMethod: st.topRpcMethod.slice(0, 160) } : {}),
    };
}

function isMultiplexedCarrierPath(path: string): boolean {
    const ep = traceApiEndpoint(path);
    return ep === 'hhpi/nativeCall' || ep === 'hhpi/operate' || ep === 'hhpi/create';
}

function persist(ledger: CausalTraceLedger, event: HostTrace, tailKey = event.method, skipLatencyOutlier = false, traceOptions?: HostTraceMiddlewareOptions): Promise<void> {
    const durationMs = Math.min(MAX_DURATION_MS, Math.max(0, Math.round(event.durationMs)));
    const tail = skipLatencyOutlier
        ? { outlier: false, surprisal: 0, thresholdSurprisal: 0, quantileMs: 0 }
        : hostTailDetector.observe(tailKey, durationMs);
    const isMemSpike = typeof event.heapDeltaMB === 'number' && event.heapDeltaMB >= REQUEST_HEAP_SPIKE_MB;
    const isOutlier = (!skipLatencyOutlier && (tail.outlier || Boolean(event.serverTiming?.outlier))) || isMemSpike;
    if (event.ok && !isOutlier) return Promise.resolve();
    const target = event.target.slice(0, 1024);
    const baseDiagnosis = buildHostDiagnosis(durationMs, tail.surprisal, isOutlier, event.serverTiming);
    const includeMem = isMemSpike || (typeof event.heapDeltaMB === 'number' && event.heapDeltaMB >= 16);
    const rawTopAllocator = isMemSpike
        ? (event.topAllocator ?? traceOptions?.getTopAllocatorHint?.() ?? getTopAllocatorHint())
        : event.topAllocator;
    const topAllocator = typeof rawTopAllocator === 'string' && rawTopAllocator.trim()
        ? rawTopAllocator.trim().slice(0, 240)
        : undefined;
    if (isMemSpike && !topAllocator) {
        try { traceOptions?.onMemoryAllocSpike?.(); } catch { /* non-blocking hint warmup */ }
    }
    const diagnosis: CausalDiagnosis | undefined = includeMem
        ? {
            ...(baseDiagnosis ?? {}),
            ...(isMemSpike ? { anomalyKind: 'MEMORY_ALLOC_SPIKE' } : {}),
            ...(event.rssMB !== undefined ? { rssMB: event.rssMB } : {}),
            ...(event.heapUsedMB !== undefined ? { heapUsedMB: event.heapUsedMB } : {}),
            ...(event.heapDeltaMB !== undefined ? { heapDeltaMB: event.heapDeltaMB } : {}),
            ...(event.nativeGapMB !== undefined ? { nativeGapMB: event.nativeGapMB } : {}),
            ...(topAllocator ? { topAllocator } : {}),
        }
        : baseDiagnosis;
    const effectiveCode = isMemSpike && event.ok ? 'MEMORY_ALLOC_SPIKE' : event.code?.slice(0, 256);
    const memSummary = isMemSpike
        ? `Request allocated +${event.heapDeltaMB} MiB heap (RSS=${event.rssMB ?? 0} MiB, Heap=${event.heapUsedMB ?? 0} MiB${topAllocator ? `, topAlloc=${topAllocator}` : ''})`
        : undefined;
    const errorMessage = memSummary
        ? (event.errorMessage ? `${memSummary} | ${event.errorMessage}` : memSummary).slice(0, 2048)
        : event.errorMessage?.slice(0, 2048);
    const identity = buildInheritedIdentity(hostRequestTraceContext.getStore(), event.identity);
    const cleanSessionId = event.sessionId?.trim() ? event.sessionId.trim().slice(0, 512) : undefined;
    const span: CausalTraceSpan = {
        traceId: 'trace-' + randomUUID(), surface: 'host', action: event.action, target,
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        startedAt: event.startedAt, settledMs: durationMs,
        outcome: isMemSpike && event.ok ? 'degraded_ui' : (event.ok ? 'stalled_pending' : 'rpc_rejected'),
        effectCode: effectiveCode,
        ...(memSummary ? { alertText: memSummary } : {}),
        rpcs: [{ method: event.method.slice(0, 256), target, offsetMs: 0, durationMs, ok: event.ok && !isMemSpike,
            semanticStatus: isMemSpike && event.ok ? 'degraded' : (event.ok ? 'ok' : 'rejected'), code: effectiveCode,
            errorMessage }],
        ...(identity ? { identity } : {}),
        ...(diagnosis ? { diagnosis } : {}),
    };
    // Trace I/O must never alter an application response or reject an upgrade.
    return ledger.record({ traces: [span] }).then(() => {}, () => {});
}

export function recordGatewayTrace(ledger: CausalTraceLedger, event: GatewayTraceEvent): Promise<void> {
    if (!event.method || isTraceSink(event.method) || !Number.isFinite(event.durationMs)) return Promise.resolve();
    if (event.method === 'changes' && event.code === 'DISPOSED') return Promise.resolve();
    const ok = event.ok !== false && event.error == null
        && !['error', 'failed', 'rejected', 'indeterminate'].includes(event.status ?? '');
    const target = event.target || [event.method, event.sourceId && 'sourceId=' + event.sourceId,
        event.sessionId && 'sessionId=' + event.sessionId, event.nativeMethod && 'nativeMethod=' + event.nativeMethod].filter(Boolean).join(' ');
    const baseMsg = event.errorMessage ?? messageOf(event.error);
    const detailText = event.detail ? JSON.stringify(event.detail) : undefined;
    const wideTiming = (event.detail?.wide && typeof event.detail.wide === 'object')
        ? event.detail.wide as ServerTimingPayload
        : undefined;
    const tailKey = [event.sourceId, event.method, event.nativeMethod].filter(Boolean).join(':');
    return persist(ledger, {
        action: 'rpc', method: event.method, target,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        identity: hostRequestTraceContext.getStore(),
        startedAt: Math.max(0, Math.round(event.startedAt ?? Date.now() - event.durationMs)), durationMs: event.durationMs, ok,
        code: event.code ?? (ok ? 'GATEWAY_SLOW' : 'GATEWAY_ERROR'),
        errorMessage: baseMsg && detailText ? `${baseMsg} | stages=${detailText}` : baseMsg ?? (detailText ? `stages=${detailText}` : undefined),
        serverTiming: wideTiming,
    }, tailKey);
}

const INSTALL = Symbol('hapi-dsh.host-trace');

export function installHostTraceMiddleware({ webServer }: { webServer: TraceServer }, ledger: CausalTraceLedger, options?: HostTraceMiddlewareOptions): () => void {
    const current = webServer as TraceServer & {
        [INSTALL]?: true;
        exact?: Map<string, Route>;
        prefixes?: Map<string, Route>;
        upgrades?: Map<string, WebUpgradeRoute>;
        fallback?: Fallback;
    };
    if (current[INSTALL]) return () => {};
    Object.defineProperty(current, INSTALL, { value: true, configurable: true });
    const restore: (() => void)[] = [];
    const originals = new WeakMap<object, object>();
    let enabled = true;

    function withHttp(handler: WebRoute['handler'], registeredPath: string): WebRoute['handler'] {
        return function (this: unknown, request, response, peer) {
            const path = pathname(request.url, registeredPath);
            const reqCtx = extractRequestTraceContext(request);
            if (!enabled || skipped(path)) {
                return runWithRequestTraceContext(reqCtx, () => Reflect.apply(handler, this, [request, response, peer]));
            }
            return runWithRequestTraceContext(reqCtx, () => {
                const startedAt = Date.now();
                const heapBefore = process.memoryUsage().heapUsed;
                const target = (request.method ?? 'GET') + ' ' + path;
                let recorded = false, returned = false, finishedAt: number | undefined;
                const report = (threw: boolean, error?: unknown) => {
                    if (recorded) return;
                    recorded = true;
                    response.off('finish', onFinish);
                    response.off('close', onClose);
                    const status = threw && response.statusCode < 400 ? 500 : response.statusCode;
                    const stHeader = typeof response.getHeader === 'function'
                        ? response.getHeader('server-timing') as string | readonly string[] | undefined
                        : undefined;
                    const memAfter = process.memoryUsage();
                    const heapDeltaMB = Math.round(((memAfter.heapUsed - heapBefore) / MiB) * 100) / 100;
                    const rssMB = Math.round((memAfter.rss / MiB) * 100) / 100;
                    const heapUsedMB = Math.round((memAfter.heapUsed / MiB) * 100) / 100;
                    const nativeGapMB = Math.round((Math.max(0, memAfter.rss - memAfter.heapTotal - memAfter.external) / MiB) * 100) / 100;
                    if (enabled) void persist(ledger, {
                        action: 'http', target, method: 'http:' + target, identity: reqCtx, startedAt, durationMs: (finishedAt ?? Date.now()) - startedAt,
                        ok: !threw && status < 500, code: 'HTTP_' + status, errorMessage: messageOf(error) ?? (response.statusMessage || STATUS_CODES[status]),
                        ...(stHeader ? { serverTiming: parseServerTiming(stHeader) } : {}),
                        heapDeltaMB, rssMB, heapUsedMB, nativeGapMB,
                    }, 'http:' + target, isMultiplexedCarrierPath(path), options);
                };
                const onFinish = () => { finishedAt ??= Date.now(); if (returned) report(false); };
                const onClose = () => {
                    if (response.writableFinished) { onFinish(); return; }
                    response.off('finish', onFinish);
                };
                response.once('finish', onFinish);
                response.once('close', onClose);
                try {
                    const result = Reflect.apply(handler, this, [request, response, peer]) as void | Promise<void>;
                    if (result) return result.then(() => {
                        returned = true;
                        if (finishedAt !== undefined) report(false);
                    }, error => {
                        report(true, error);
                        throw error;
                    });
                    returned = true;
                    if (finishedAt !== undefined) report(false);
                } catch (error) {
                    report(true, error);
                    throw error;
                }
            });
        };
    }

    function withResource(resource: WebResourceRoute['resource'], registeredPath: string): WebResourceRoute['resource'] {
        return function (this: unknown, request, peer) {
            const path = pathname(request.url, registeredPath);
            const reqCtx = extractRequestTraceContext(request);
            if (!enabled || peer || skipped(path)) {
                return runWithRequestTraceContext(reqCtx, () => Reflect.apply(resource, this, [request, peer]));
            }
            return runWithRequestTraceContext(reqCtx, async () => {
                const startedAt = Date.now();
                const target = request.method + ' ' + path;
                const report = (status: number, statusText?: string, threw = false) => {
                    if (enabled) void persist(ledger, { action: 'http', target, method: 'http:' + target, identity: reqCtx, startedAt, durationMs: Date.now() - startedAt,
                        ok: !threw && status < 500, code: 'HTTP_' + status, errorMessage: statusText });
                };
                try {
                    const response = await Reflect.apply(resource, this, [request, peer]) as Response;
                    report(response.status, response.statusText);
                    return response;
                } catch (error) {
                    report(500, messageOf(error), true);
                    throw error;
                }
            });
        };
    }

    function withRoute(route: Route): Route {
        if (skipped(route.path)) return route;
        const wrapped = 'handler' in route ? { ...route, handler: withHttp(route.handler, route.path) }
            : { ...route, resource: withResource(route.resource, route.path) };
        originals.set(wrapped, route);
        return wrapped;
    }

    function withUpgrade(route: WebUpgradeRoute): WebUpgradeRoute {
        const wrapped: WebUpgradeRoute = { ...route, handler(request, socket, head, peer) {
            const path = pathname(request.url, route.path);
            const reqCtx = extractRequestTraceContext(request);
            if (!enabled || skipped(path)) return runWithRequestTraceContext(reqCtx, () => route.handler(request, socket, head, peer));
            return runWithRequestTraceContext(reqCtx, () => {
                const startedAt = Date.now(), target = (request.method ?? 'GET') + ' ' + path;
                let settledAt: number | undefined;
                let reported = false;
                const report = (code: string, ok: boolean, error?: unknown) => {
                    if (reported || !enabled) return;
                    reported = true;
                    void persist(ledger, { action: 'ws', target, method: 'ws:' + path, identity: reqCtx, startedAt,
                        durationMs: (settledAt ?? Date.now()) - startedAt, ok, code, errorMessage: messageOf(error) });
                };
                const originalWrite = socket.write;
                const spyWrite = (function (this: typeof socket, ...args: unknown[]) {
                    if (settledAt === undefined) {
                        settledAt = Date.now();
                        socket.write = originalWrite;
                        const firstChunk = typeof args[0] === 'string' ? args[0] : Buffer.isBuffer(args[0]) ? args[0].toString('latin1', 0, 24) : '';
                        const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(firstChunk);
                        const status = statusMatch ? Number(statusMatch[1]) : 101;
                        if (status >= 500) report('WS_HTTP_' + status, false, firstChunk.split('\r\n', 1)[0]);
                        else report('WS_SLOW', true);
                    }
                    return Reflect.apply(originalWrite, this, args) as boolean;
                }) as typeof socket.write;
                socket.write = spyWrite;
                let reportedError: unknown;
                const onError = (error: unknown) => {
                    const errCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
                    if (settledAt !== undefined && (errCode === 'EPIPE' || errCode === 'ECONNRESET')) return;
                    reportedError = error;
                    report('WS_ERROR', false, error);
                };
                socket.on(errorMonitor, onError);
                socket.once('close', () => {
                    if (socket.write === spyWrite) socket.write = originalWrite;
                    socket.off(errorMonitor, onError);
                });
                const failed = (error: unknown): never => {
                    if (reportedError !== error) report('WS_ERROR', false, error);
                    throw error;
                };
                try {
                    const result = route.handler(request, socket, head, peer);
                    if (result) return result.then(() => { report('WS_SLOW', true); }, failed);
                    if (settledAt !== undefined) report('WS_SLOW', true);
                } catch (error) { failed(error); }
            });
        } };
        originals.set(wrapped, route);
        return wrapped;
    }

    function withFallback(fallback: Fallback): Fallback {
        const wrapped = typeof fallback === 'function' ? withHttp(fallback, '/') : { resource: withResource(fallback.resource, '/') };
        originals.set(wrapped, fallback);
        return wrapped;
    }

    function intercept<K extends keyof TraceServer>(key: K, wrapper: TraceServer[K]): void {
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        Object.defineProperty(current, key, { configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false, value: wrapper });
        restore.push(() => {
            if (Object.getOwnPropertyDescriptor(current, key)?.value !== wrapper) return;
            if (descriptor) Object.defineProperty(current, key, descriptor);
            else Reflect.deleteProperty(current, key);
        });
    }

    const register = current.register, registerUpgrade = current.registerUpgrade, registerFallback = current.registerFallback;
    intercept('register', function (this: TraceServer, route: Route) { return register.call(this, withRoute(route)); });
    intercept('registerUpgrade', function (this: TraceServer, route: WebUpgradeRoute) { return registerUpgrade.call(this, withUpgrade(route)); });
    if (registerFallback) intercept('registerFallback', function (this: TraceServer, fallback: Fallback) {
        return registerFallback.call(this, withFallback(fallback));
    });

    // The pinned WebServer mounts the authenticated /api route before this
    // plugin starts. Wrap its existing tables in place, preserving route disposers.
    function coverRoutes<T extends object>(table: Map<string, T> | undefined, wrap: (route: T) => T): void {
        if (!(table instanceof Map)) return;
        for (const [path, route] of table) table.set(path, wrap(route));
        restore.push(() => {
            for (const [path, route] of table) {
                const original = originals.get(route) as T | undefined;
                if (original) table.set(path, original);
            }
        });
    }
    coverRoutes(current.exact, withRoute);
    coverRoutes(current.prefixes, withRoute);
    coverRoutes(current.upgrades, withUpgrade);
    if (current.fallback) current.fallback = withFallback(current.fallback);
    restore.push(() => {
        if (!current.fallback) return;
        const original = originals.get(current.fallback) as Fallback | undefined;
        if (original) current.fallback = original;
    });

    return () => {
        if (!enabled) return;
        enabled = false;
        for (const undo of restore.reverse()) undo();
        Reflect.deleteProperty(current, INSTALL);
    };
}
