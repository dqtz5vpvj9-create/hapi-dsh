import { appBadge, serveBadge } from './compatibility-routes.ts';
import { keepSocketAlive } from '../shared/socket-keepalive.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { connectWeb, type WebLink } from '@dsh-remote/native-runtime/web/client';
import type { WebTransport } from '@dsh-remote/native-runtime/web/source';
import { currentTraceparent, formatTraceparent, parseServerTiming } from '@dsh-remote/native-runtime';
import type { RemoteCarrierConfig } from '../shared/remote-carrier.ts';
import { watch, type FSWatcher } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { DSH_VERSION } from '../cli/config.ts';
import { BOOTSTRAP_PATH, CHUNK_BYTES, MACHINE_PREFIX, MACHINES_PATH, MAX_CHANNELS, MAX_FRAME_BYTES, MAX_SOCKET_BYTES, RUNNER_PATH, SOCKET_PATH,
    filterHeaders, safeSocketClose, validateUpstreamPath, validIdentifier, type FederatedMachine, type FederationFrame, type WireHeaders } from '../runner/protocol.ts';
import { bytes, deliverSocketData, Tunnel } from '../runner/tunnel.ts';
import { identityMatches, runtimeIdentity, RUNTIME_PROTOCOL, type RuntimeIdentityV1 } from '../runner/identity.ts';
import { matchesPairingToken, readPairingStore, type PairedMachine } from './federation-credentials.ts';

export type { FederatedMachine } from '../runner/protocol.ts';
export interface FederationMount {
    webServer: {
        register(route: { kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void;
        registerUpgrade(route: { path: string; auth?: 'anonymous'; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }): () => void;
    };
    authorize(req: IncomingMessage): number | undefined;
}

interface RunnerState { machine: FederatedMachine; tunnel: WebTransport; credentialHash: string; remote?: true }
interface CachedPluginArtifact { headers: string[]; body: Buffer; expiresAt?: number }
interface CachedRemoteCatalog {
    valueJson: string;
    revision?: number;
    sourcesJson?: string;
    sessionIds: Set<string>;
    fetchedAt: number;
    generation: number;
    revalidating?: Promise<void>;
}
interface CachedRemoteRead {
    valueJson: string;
    updatedAt: number;
    fetchedAt: number;
    generation: number;
}
interface LowPriorityLimiter { active: number; queue: Array<() => void> }
interface HttpChannel {
    owner: WebTransport; request: IncomingMessage; response: ServerResponse; writer: ResponseWriter; timer: ReturnType<typeof setTimeout>; done: boolean;
    startedAt: number;
    absoluteDeadline: boolean;
    perRpcTimeout?: boolean;
    releaseLowPriority?: () => void;
    cacheKey?: string; cacheImmutable?: boolean; cacheExpiresAt?: number; cacheStatus?: number; cacheHeaders?: string[]; cacheChunks?: Buffer[]; cacheBytes?: number;
    catalogCapture?: { machineId: string; generation: number; status?: number; chunks: Buffer[]; bytes: number };
    readCapture?: { machineId: string; sessionId: string; limitKey: string; generation: number; status?: number; chunks: Buffer[]; bytes: number };
}
const boundedRpc = new Map<string, number>([
    ['/api/hhpi/catalog', 25_000], ['/api/hhpi/catalogDelta', 25_000], ['/api/hhpi/read', 35_000], ['/api/hhpi/nativeCall', 25_000],
    ['/api/hhpi/nativeCapabilities', 25_000], ['/api/settings/describe', 25_000],
    ['/api/agentPresets/list', 25_000], ['/api/permissionPresets/catalog', 25_000],
    ['/api/session/list', 25_000], ['/api/session/modelCatalog', 25_000],
]);
const LOW_PRIORITY_RPC_PATHS = new Set([
    '/api/session/list',
    '/api/session/modelCatalog',
    '/api/dynamicCordisRunner/inventory',
    '/api/dynamicCordisRunner/syncInspectManifest',
    '/api/settings/describe',
    '/api/agentPresets/list',
    '/api/permissionPresets/catalog',
]);
const MAX_LOW_PRIORITY_INFLIGHT = 2;
const PLUGIN_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const PLUGIN_CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const PLUGIN_CACHE_MAX_ENTRIES = 96;
export interface ApplicationReadResponse { status: number; body: Uint8Array<ArrayBuffer>; headers?: WireHeaders }
interface ApplicationChannel {
    owner: WebTransport; machineId: string; status?: number; headers?: WireHeaders; maxBytes?: number; chunks: Buffer[]; bytes: number;
    resolve(value: ApplicationReadResponse): void; reject(error: unknown): void;
    timer: ReturnType<typeof setTimeout>; cleanup(): void;
}
const APPLICATION_MAX_BYTES = 1024 * 1024;
const APPLICATION_PATHS = new Set(['catalog', 'poll', 'authorize', 'authorize-many', 'locate', 'request'].map(name => `/hapi-dsh/application/attention/${name}`));
interface SocketChannel {
    owner: WebTransport;
    request: IncomingMessage;
    stream: Duplex;
    head: Buffer;
    protocols: string[];
    socket?: WebSocket;
    timer?: ReturnType<typeof setTimeout>;
    stopPing?: () => void;
    pendingClose?: () => void;
    queue: Promise<void>;
}

function rawHeaders(request: IncomingMessage): WireHeaders {
    const result: WireHeaders = [];
    for (let index = 0; index < request.rawHeaders.length; index += 2) result.push([request.rawHeaders[index]!, request.rawHeaders[index + 1]!]);
    return filterHeaders(result, 'request');
}

function rejectUpgrade(socket: Duplex, status: number): void {
    socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * The official compression middleware preserves write()/drain backpressure,
 * but does not forward write callbacks. One drain listener per response also
 * stays bounded when that middleware forwards it to a compression stream.
 */
class ResponseWriter {
    private closed = false;
    private wake: (() => void) | undefined;
    private readonly drained = (): void => { const wake = this.wake; this.wake = undefined; wake?.(); };
    private readonly ended = (): void => { this.closed = true; this.drained(); };
    constructor(private readonly response: ServerResponse) {
        response.on('drain', this.drained);
        response.once('close', this.ended);
        response.once('error', this.ended);
    }
    async write(data: Buffer): Promise<void> {
        if (this.closed || this.response.destroyed || this.response.writableEnded) return;
        await new Promise<void>(resolve => {
            this.wake = resolve;
            try { if (this.response.write(data)) this.drained(); }
            catch { this.ended(); this.response.destroy(); }
            // A synchronous close/error must not leave a newly installed waiter.
            if (this.closed || this.response.destroyed || this.response.writableEnded) this.drained();
        });
    }
    dispose(): void {
        this.ended();
        this.response.off('drain', this.drained);
        this.response.off('close', this.ended);
        this.response.off('error', this.ended);
    }
}

/** Authenticated, identity-preserving proxy for complete official DSH Web transports. */
export class FederationHub {
    private paired = new Map<string, PairedMachine>();
    private pairingInventoryComplete = false;
    private readonly retryAfter = new WeakMap<WebTransport, number>();
    private readonly runners = new Map<string, RunnerState>();
    private readonly previous = new Map<string, FederatedMachine>();
    private readonly http = new Map<string, HttpChannel>();
    private readonly pluginCache = new Map<string, CachedPluginArtifact>();
    private pluginCacheBytes = 0;
    private readonly remoteCatalogCache = new Map<string, CachedRemoteCatalog>();
    private readonly remoteReadCache = new Map<string, CachedRemoteRead>();
    private readonly warmingRemoteReads = new Set<string>();
    private readonly remoteCatalogGeneration = new Map<string, number>();
    private readonly lowPriorityLimiters = new WeakMap<WebTransport, LowPriorityLimiter>();
    private readonly application = new Map<string, ApplicationChannel>();
    private readonly sockets = new Map<string, SocketChannel>();
    private readonly listeners = new Set<() => void>();
    private readonly runnerServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES });
    private readonly selectedProtocols = new WeakMap<IncomingMessage, string>();
    private readonly browserServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_SOCKET_BYTES,
        handleProtocols: (_offered, request) => this.selectedProtocols.get(request) || false });
    private readonly disposers: Array<() => void> = [];
    private watcher?: FSWatcher;
    private refreshTimer?: ReturnType<typeof setInterval>;
    private refresh: Promise<void> = Promise.resolve();
    private mounted = false;
    private closed = false;

    private readonly identity: RuntimeIdentityV1;
    private readonly remoteHosts = new Map<string, AbortController>();
    private readonly remoteLifetime = new AbortController();

    constructor(private readonly options: { credentialsFile: string; httpIdleTimeoutMs?: number; applicationTimeoutMs?: number; identity?: RuntimeIdentityV1; prewarmRunner?: boolean }) {
        this.identity = options.identity ?? runtimeIdentity({ dshVersion: DSH_VERSION });
    }

    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    private changed(): void { for (const listener of this.listeners) { try { listener(); } catch { /* observers cannot break transport cleanup */ } } }

    listMachines(): FederatedMachine[] {
        return [...new Set([...this.paired.keys(), ...this.remoteHosts.keys()])].map(id => {
            const paired = this.paired.get(id);
            const state = this.runners.get(id)?.machine ?? this.previous.get(id);
            return { id, dshVersion: DSH_VERSION, baseUrl: `${MACHINE_PREFIX}/${encodeURIComponent(id)}/`,
                socketUrl: `${SOCKET_PATH}?machine=${encodeURIComponent(id)}`, ...state, name: paired?.name ?? state?.name ?? id, online: this.runners.has(id) };
        }).sort((a, b) => a.name.localeCompare(b.name));
    }

    /** A failed policy read closes transports but does not assert a revocation. */
    get hostsComplete(): boolean { return this.pairingInventoryComplete; }

    async refreshCredentials(): Promise<void> {
        const operation = this.refresh.then(async () => {
            let store;
            try { store = await readPairingStore(this.options.credentialsFile); }
            catch (error) {
                this.pairingInventoryComplete = false;
                this.paired.clear();
                for (const state of this.runners.values()) if (!state.remote) state.tunnel.close(1008);
                this.changed();
                throw error;
            }
            if (this.closed) return;
            this.paired = new Map(store.machines.map((machine) => [machine.id, machine]));
            this.pairingInventoryComplete = true;
            for (const [id, state] of this.runners) if (!state.remote && this.paired.get(id)?.tokenHash !== state.credentialHash) state.tunnel.close(1008);
            this.changed();
        });
        this.refresh = operation.catch(() => {});
        return operation;
    }

    async mount({ webServer, authorize }: FederationMount): Promise<void> {
        if (this.mounted || this.closed) throw new Error('FederationHub can be mounted only once');
        await this.refreshCredentials();
        this.mounted = true;
        this.disposers.push(webServer.register({ kind: 'exact', path: MACHINES_PATH, handler: (req, res) => {
            const rejection = authorize(req);
            if (rejection) { res.writeHead(rejection); res.end(); return; }
            if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ machines: this.listMachines() }));
        } }));
        this.disposers.push(webServer.register({ kind: 'prefix', path: MACHINE_PREFIX, handler: async (req, res) => {
            const rejection = authorize(req);
            if (rejection) { res.writeHead(rejection); res.end(); return; }
            await this.proxyHttp(req, res);
        } }));
        this.disposers.push(webServer.registerUpgrade({ path: RUNNER_PATH, auth: 'anonymous', handler: (req, socket, head) => this.admitRunner(req, socket, head) }));
        this.disposers.push(webServer.registerUpgrade({ path: SOCKET_PATH, handler: (req, socket, head) => {
            const rejection = authorize(req);
            if (rejection) { rejectUpgrade(socket, rejection); return; }
            this.admitBrowserSocket(req, socket, head);
        } }));
        try { this.watcher = watch(dirname(this.options.credentialsFile), () => { void this.refreshCredentials().catch(() => {}); }); }
        catch { /* A not-yet-created pairing directory is picked up by the periodic refresh. */ }
        this.refreshTimer = setInterval(() => { void this.refreshCredentials().catch(() => {}); }, 15_000);
        this.refreshTimer.unref();
    }

    private async admitRunner(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        try { await this.refreshCredentials(); }
        catch { rejectUpgrade(socket, 503); return; }
        if (this.closed) { rejectUpgrade(socket, 503); return; }
        let url: URL;
        try { url = new URL(request.url ?? '/', 'http://hub.local'); }
        catch { rejectUpgrade(socket, 400); return; }
        const id = url.searchParams.get('machine');
        const paired = id ? this.paired.get(id) : undefined;
        const header = request.headers.authorization;
        const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
        if (!paired || !matchesPairingToken(token, paired.tokenHash)) { rejectUpgrade(socket, 401); return; }
        if (this.remoteHosts.has(paired.id) || this.runners.has(paired.id)) { rejectUpgrade(socket, 409); return; }
        this.runnerServer.handleUpgrade(request, socket, head, (ws) => {
            let established = false;
            const timeout = setTimeout(() => tunnel.close(1008), 10_000);
            timeout.unref();
            const tunnel = new Tunnel(ws, async (frame) => {
                if (!established) {
                    if (frame.type !== 'hello' || frame.protocol !== RUNTIME_PROTOCOL || frame.machineId !== paired.id
                        || frame.dshVersion !== DSH_VERSION || !identityMatches(frame.identity, this.identity)
                        || this.runners.has(paired.id) || this.paired.get(paired.id)?.tokenHash !== paired.tokenHash || this.closed) {
                        tunnel.close(1008); return;
                    }
                    established = true;
                    ws.on('pong', () => this.retryAfter.delete(tunnel));
                    clearTimeout(timeout);
                    const machine: FederatedMachine = { id: paired.id, name: paired.name, online: true, dshVersion: frame.dshVersion,
                        generation: frame.generation, connectedAt: Date.now(), baseUrl: `${MACHINE_PREFIX}/${encodeURIComponent(paired.id)}/`,
                        socketUrl: `${SOCKET_PATH}?machine=${encodeURIComponent(paired.id)}` };
                    this.runners.set(paired.id, { machine, tunnel, credentialHash: paired.tokenHash });
                    try { await tunnel.send({ type: 'welcome', protocol: RUNTIME_PROTOCOL, identity: this.identity }); }
                    catch {
                        if (this.runners.get(paired.id)?.tunnel === tunnel) this.runners.delete(paired.id);
                        tunnel.close(1011); return;
                    }
                    this.evictTransientCache(paired.id);
                    if (this.options.prewarmRunner) void this.warmRunner(paired.id, tunnel);
                    this.changed();
                    return;
                }
                await this.handleRunnerFrame(tunnel, frame);
            }, () => {
                clearTimeout(timeout);
                const state = this.runners.get(paired.id);
                if (state?.tunnel === tunnel) {
                    this.runners.delete(paired.id);
                    this.previous.set(paired.id, { ...state.machine, online: false, disconnectedAt: Date.now() });
                    this.endChannels(tunnel, paired.id);
                    this.changed();
                } else {
                    this.endChannels(tunnel);
                }
            });
        });
    }

    /** Explicit source cutover. A configured Remote source never falls back
     * to a legacy Runner, including while it is offline or reconnecting. */
    bindRemote(config: RemoteCarrierConfig, client: {
        authorizeThroughHost(): Promise<void>;
        webForHost(id: string, key: string, signal?: AbortSignal): Promise<WebLink>;
    }): () => void {
        const control = new AbortController();
        const signal = AbortSignal.any([control.signal, this.remoteLifetime.signal]);
        const bindings = config.hosts.filter(host => host.hostId !== 'local');
        const ids = new Set(bindings.map(binding => binding.hostId));
        if (ids.size !== bindings.length || [...ids].some(id => this.remoteHosts.has(id))) throw new Error('Remote Host is already bound');
        for (const binding of bindings) {
            this.remoteHosts.set(binding.hostId, control);
            this.runners.get(binding.hostId)?.tunnel.close();
            void (async () => {
                let failures = 0;
                while (!signal.aborted) {
                    let transport: Awaited<ReturnType<typeof connectWeb>> | undefined;
                    let ended!: () => void;
                    const disconnected = new Promise<void>(resolve => { ended = resolve; });
                    try {
                        await client.authorizeThroughHost();
                        signal.throwIfAborted();
                        const link = await client.webForHost(binding.deviceId, binding.identityKey, signal);
                        const monitored: WebLink = {
                            onClose: listener => link.onClose(listener),
                            call: async (input, signal) => {
                                const reply = await link.call(input, signal);
                                // The pinned Remote carrier emits an empty final packet on idle reads.
                                if (transport && input && typeof input === 'object' && 'op' in input && input.op === 'read'
                                    && reply && typeof reply === 'object' && 'data' in reply && reply.data === ''
                                    && 'final' in reply && reply.final === true) this.retryAfter.delete(transport);
                                return reply;
                            },
                        };
                        transport = await connectWeb(monitored, { signal,
                            validateIdentity: identity => identityMatches(identity as RuntimeIdentityV1, this.identity),
                            receive: frame => { if (transport) return this.handleRunnerFrame(transport, frame); },
                            ended: () => {
                                const current = this.runners.get(binding.hostId);
                                if (transport && current?.tunnel === transport) {
                                    this.runners.delete(binding.hostId);
                                    this.previous.set(binding.hostId, { ...current.machine, online: false, disconnectedAt: Date.now() });
                                    this.endChannels(transport, binding.hostId); this.changed();
                                }
                                ended();
                            },
                        });
                        signal.throwIfAborted();
                        if (!transport.isOpen) throw new Error('Remote Web connection closed during admission');
                        const machine: FederatedMachine = { id: binding.hostId,
                            name: this.paired.get(binding.hostId)?.name ?? binding.hostId,
                            online: true, dshVersion: DSH_VERSION, generation: randomUUID(), connectedAt: Date.now(),
                            baseUrl: `${MACHINE_PREFIX}/${encodeURIComponent(binding.hostId)}/`,
                            socketUrl: `${SOCKET_PATH}?machine=${encodeURIComponent(binding.hostId)}` };
                        this.runners.set(binding.hostId, { machine, tunnel: transport, credentialHash: '', remote: true });
                        this.evictTransientCache(binding.hostId);
                        if (this.options.prewarmRunner) void this.warmRunner(binding.hostId, transport);
                        failures = 0; this.changed();
                        await disconnected;
                    } catch { transport?.close(); }
                    if (!signal.aborted) await delay(Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)), undefined, { signal }).catch(() => {});
                }
            })();
        }
        return () => {
            control.abort();
            for (const binding of bindings) {
                if (this.remoteHosts.get(binding.hostId) !== control) continue;
                this.remoteHosts.delete(binding.hostId);
                const state = this.runners.get(binding.hostId);
                if (state?.remote) state.tunnel.close();
            }
        };
    }

    private channels(owner: WebTransport): number {
        return [...this.http.values(), ...this.application.values(), ...this.sockets.values()].filter((channel) => channel.owner === owner).length;
    }

    private applicationOwner(machineId: string): RunnerState {
        const state = this.runners.get(machineId), paired = this.paired.get(machineId);
        if (this.closed || !state || (!state.remote && (!paired || paired.tokenHash !== state.credentialHash)) || !state.tunnel.isOpen) throw new Error('The paired source Runner is unavailable or no longer authorized.');
        return state;
    }
    /** Host-internal, read-only application requests over the already paired Runner transport. */
    async readApplication(machineId: string, path: string, signal: AbortSignal): Promise<ApplicationReadResponse> {
        signal.throwIfAborted();
        const safePath = validateUpstreamPath(path), address = new URL(safePath, 'http://dsh.local');
        if (!APPLICATION_PATHS.has(address.pathname)) throw new Error('This path is not a read-only source attention application endpoint.');
        const state = this.applicationOwner(machineId);
        if (this.channels(state.tunnel) >= MAX_CHANNELS) throw new Error('The Runner channel limit has been reached.');
        const id = randomUUID();
        return new Promise<ApplicationReadResponse>((resolve, reject) => {
            const cancel = (error: unknown): void => {
                this.failApplication(id, error);
                void state.tunnel.send({ type: 'http-cancel', id }).catch(() => {});
            };
            const abort = (): void => cancel(signal.reason);
            const timer = setTimeout(() => cancel(new Error('The source attention request exceeded its deadline.')), Math.min(this.options.applicationTimeoutMs ?? 25_000, 25_000));
            timer.unref();
            const channel: ApplicationChannel = { owner: state.tunnel, machineId, chunks: [], bytes: 0, resolve, reject, timer,
                cleanup: () => signal.removeEventListener('abort', abort) };
            this.application.set(id, channel); signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) { abort(); return; }
            void (async () => {
                if (!this.application.has(id)) return;
                await state.tunnel.send({ type: 'http-open', id, method: 'GET', path: safePath, headers: [['accept', 'application/json']] });
                if (this.application.has(id)) await state.tunnel.send({ type: 'http-end', id, lane: 'request' });
            })().catch(error => cancel(error));
        });
    }

    private bumpCatalogGeneration(machineId: string): number {
        const next = (this.remoteCatalogGeneration.get(machineId) ?? 0) + 1;
        this.remoteCatalogGeneration.set(machineId, next);
        this.remoteCatalogCache.delete(machineId);
        const prefix = `${machineId}\0`;
        for (const key of this.remoteReadCache.keys()) {
            if (key.startsWith(prefix)) this.remoteReadCache.delete(key);
        }
        return next;
    }

    hasAdvertisedSession(machineId: string, sessionId: string): boolean {
        return this.remoteCatalogCache.get(machineId)?.sessionIds.has(sessionId) === true;
    }

    private storeRemoteReadFromEnvelope(machineId: string, sessionId: string, limitKey: string, generation: number, rawBody: Buffer): void {
        if ((this.remoteCatalogGeneration.get(machineId) ?? 0) !== generation) return;
        if (!this.runners.has(machineId)) return;
        try {
            const decoded = JSON.parse(rawBody.toString('utf8')) as {
                type?: unknown;
                result?: {
                    ok?: unknown;
                    value?: {
                        hasAfter?: unknown;
                        session?: { id?: unknown; status?: unknown; updatedAt?: unknown; pendingRequests?: unknown[] };
                    };
                };
            };
            if (decoded?.type !== 'server-response' || decoded.result?.ok !== true) return;
            const val = decoded.result.value;
            if (!val || typeof val !== 'object' || val.hasAfter !== false) return;
            const sess = val.session;
            if (!sess || sess.id !== sessionId || sess.status !== 'idle') return;
            if (Array.isArray(sess.pendingRequests) && sess.pendingRequests.length > 0) return;
            const cacheKey = `${machineId}\0${sessionId}\0${limitKey}`;
            this.remoteReadCache.delete(cacheKey);
            while (this.remoteReadCache.size >= 64) {
                this.remoteReadCache.delete(this.remoteReadCache.keys().next().value!);
            }
            this.remoteReadCache.set(cacheKey, {
                valueJson: JSON.stringify(val),
                updatedAt: typeof sess.updatedAt === 'number' && Number.isFinite(sess.updatedAt) ? sess.updatedAt : 0,
                fetchedAt: Date.now(),
                generation,
            });
        } catch { /* Malformed read payload is never cached. */ }
    }

    private warmOneRemoteRead(machineId: string, owner: WebTransport, generation: number, sessionId: string, limit: number): Promise<void> {
        const limitKey = String(limit);
        const cacheKey = `${machineId}\0${sessionId}\0${limitKey}`;
        if (this.warmingRemoteReads.has(cacheKey)) return Promise.resolve();
        if (this.closed || this.runners.get(machineId)?.tunnel !== owner || !owner.isOpen) return Promise.resolve();
        if (this.channels(owner) >= 3) return Promise.resolve();
        this.warmingRemoteReads.add(cacheKey);
        const reqJson = JSON.stringify({
            type: 'client-request',
            rpcId: `hub-read-warm-${randomUUID()}`,
            method: 'hhpi/read',
            payload: { args: { request: { sessionId, limit } } },
        });
        return this.fetchInternalRunnerPostJson(machineId, owner, '/api/hhpi/read', reqJson, PLUGIN_CACHE_MAX_ENTRY_BYTES)
            .then(res => {
                if (res.status === 200 && this.runners.get(machineId)?.tunnel === owner) {
                    this.storeRemoteReadFromEnvelope(machineId, sessionId, limitKey, generation, Buffer.from(res.body));
                }
            })
            .catch(() => {})
            .finally(() => { this.warmingRemoteReads.delete(cacheKey); });
    }

    private async warmRunnerTopSessions(
        machineId: string,
        owner: WebTransport,
        generation: number,
        sessions: Array<{ id?: unknown; status?: unknown; updatedAt?: unknown }>,
    ): Promise<void> {
        const candidates: Array<{ id: string; updatedAt: number }> = [];
        for (const s of sessions) {
            if (typeof s?.id !== 'string' || !s.id || s.status !== 'idle') continue;
            const updatedAt = typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : 0;
            if (candidates.length < 3 || s.id.includes('422f0f07') || s.id.includes('01a1f1c6')) {
                if (!candidates.some(c => c.id === s.id)) candidates.push({ id: s.id, updatedAt });
            }
            if (candidates.length >= 5) break;
        }
        for (const cand of candidates) {
            for (const limit of [160, 100, 20]) {
                if (this.closed || this.runners.get(machineId)?.tunnel !== owner || !owner.isOpen) return;
                if ((this.remoteCatalogGeneration.get(machineId) ?? 0) !== generation) return;
                const hit = this.remoteReadCache.get(`${machineId}\0${cand.id}\0${limit}`);
                if (hit && hit.generation === generation && hit.updatedAt === cand.updatedAt) continue;
                while (this.channels(owner) >= 3) {
                    await delay(120);
                    if (this.closed || this.runners.get(machineId)?.tunnel !== owner) return;
                }
                await this.warmOneRemoteRead(machineId, owner, generation, cand.id, limit);
            }
        }
    }

    private storeRemoteCatalogFromEnvelope(machineId: string, generation: number, rawBody: Buffer): void {
        if ((this.remoteCatalogGeneration.get(machineId) ?? 0) !== generation) return;
        const runner = this.runners.get(machineId);
        if (!runner) return;
        try {
            const decoded = JSON.parse(rawBody.toString('utf8')) as {
                type?: unknown;
                result?: {
                    ok?: unknown;
                    value?: {
                        revision?: unknown;
                        sessions?: Array<{ id?: unknown; status?: unknown; updatedAt?: unknown }>;
                        sources?: unknown;
                    };
                };
            };
            if (decoded?.type !== 'server-response' || decoded.result?.ok !== true) return;
            const val = decoded.result.value;
            if (!val || typeof val !== 'object' || !Array.isArray(val.sources) || !Array.isArray(val.sessions)) return;
            const sessionIds = new Set<string>();
            const idleUpdatedById = new Map<string, number>();
            for (const s of val.sessions) {
                if (typeof s?.id === 'string' && s.id) {
                    sessionIds.add(s.id);
                    if (s.status === 'idle' && typeof s.updatedAt === 'number') {
                        idleUpdatedById.set(s.id, s.updatedAt);
                    }
                }
            }
            const prefix = `${machineId}\0`;
            for (const [k, entry] of this.remoteReadCache) {
                if (!k.startsWith(prefix)) continue;
                const sid = k.slice(prefix.length).split('\0', 1)[0] ?? '';
                const expectedUpdated = idleUpdatedById.get(sid);
                if (expectedUpdated === undefined || expectedUpdated !== entry.updatedAt) {
                    this.remoteReadCache.delete(k);
                }
            }
            this.remoteCatalogCache.set(machineId, {
                valueJson: JSON.stringify(val),
                ...(typeof val.revision === 'number' ? { revision: val.revision } : {}),
                sourcesJson: JSON.stringify(val.sources),
                sessionIds,
                fetchedAt: Date.now(),
                generation,
            });
            if (this.options.prewarmRunner) {
                void this.warmRunnerTopSessions(machineId, runner.tunnel, generation, val.sessions).catch(() => {});
            }
        } catch { /* Malformed catalog payload is never cached. */ }
    }

    private evictTransientCache(machineId: string): void {
        this.bumpCatalogGeneration(machineId);
        const prefix = `${machineId}:`;
        for (const [key, entry] of this.pluginCache) {
            if (key.startsWith(prefix) && entry.expiresAt !== undefined) {
                this.pluginCacheBytes -= entry.body.length;
                this.pluginCache.delete(key);
            }
        }
    }

    private storeCacheEntry(cacheKey: string, headers: string[], body: Buffer, expiresAt?: number): void {
        if (body.length > PLUGIN_CACHE_MAX_ENTRY_BYTES || body.length > PLUGIN_CACHE_MAX_TOTAL_BYTES) return;
        const prev = this.pluginCache.get(cacheKey);
        if (prev) { this.pluginCacheBytes -= prev.body.length; this.pluginCache.delete(cacheKey); }
        while ((this.pluginCache.size >= PLUGIN_CACHE_MAX_ENTRIES || this.pluginCacheBytes + body.length > PLUGIN_CACHE_MAX_TOTAL_BYTES) && this.pluginCache.size > 0) {
            const oldestKey = this.pluginCache.keys().next().value!;
            this.pluginCacheBytes -= this.pluginCache.get(oldestKey)!.body.length;
            this.pluginCache.delete(oldestKey);
        }
        this.pluginCache.set(cacheKey, { headers, body, ...(expiresAt !== undefined ? { expiresAt } : {}) });
        this.pluginCacheBytes += body.length;
    }

    private fetchInternalRunnerGet(machineId: string, owner: WebTransport, path: string, maxBytes: number): Promise<ApplicationReadResponse> {
        if (this.closed || this.runners.get(machineId)?.tunnel !== owner || !owner.isOpen) return Promise.reject(new Error('Runner disconnected'));
        if (this.channels(owner) >= Math.floor(MAX_CHANNELS / 2)) return Promise.reject(new Error('Runner busy'));
        const id = randomUUID();
        return new Promise<ApplicationReadResponse>((resolve, reject) => {
            const cancel = (error: unknown): void => {
                this.failApplication(id, error);
                void owner.send({ type: 'http-cancel', id }).catch(() => {});
            };
            const timer = setTimeout(() => cancel(new Error('Prewarm timeout')), 20_000);
            timer.unref();
            this.application.set(id, { owner, machineId, maxBytes, chunks: [], bytes: 0, resolve, reject, timer, cleanup: () => {} });
            void (async () => {
                if (!this.application.has(id)) return;
                await owner.send({ type: 'http-open', id, method: 'GET', path, headers: [['accept', '*/*']] });
                if (this.application.has(id)) await owner.send({ type: 'http-end', id, lane: 'request' });
            })().catch(error => cancel(error));
        });
    }

    private acquireLowPrioritySlot(owner: WebTransport, response: ServerResponse): Promise<(() => void) | undefined> {
        let limiter = this.lowPriorityLimiters.get(owner);
        if (!limiter) {
            limiter = { active: 0, queue: [] };
            this.lowPriorityLimiters.set(owner, limiter);
        }
        const makeReleaser = (lim: LowPriorityLimiter): (() => void) => {
            let released = false;
            return () => {
                if (released) return;
                released = true;
                lim.active = Math.max(0, lim.active - 1);
                const next = lim.queue.shift();
                next?.();
            };
        };
        if (limiter.active < MAX_LOW_PRIORITY_INFLIGHT) {
            limiter.active++;
            return Promise.resolve(makeReleaser(limiter));
        }
        return new Promise<(() => void) | undefined>(resolve => {
            let settled = false;
            const wake = () => {
                if (settled) return;
                settled = true;
                response.off('close', onAbort);
                if (response.destroyed || response.writableEnded || !owner.isOpen) {
                    const next = limiter!.queue.shift();
                    next?.();
                    resolve(undefined);
                    return;
                }
                limiter!.active++;
                resolve(makeReleaser(limiter!));
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                const idx = limiter!.queue.indexOf(wake);
                if (idx >= 0) limiter!.queue.splice(idx, 1);
                resolve(undefined);
            };
            response.once('close', onAbort);
            limiter!.queue.push(wake);
        });
    }

    private fetchInternalRunnerPostJson(machineId: string, owner: WebTransport, path: string, payloadJson: string, maxBytes: number): Promise<ApplicationReadResponse> {
        if (this.closed || this.runners.get(machineId)?.tunnel !== owner || !owner.isOpen) return Promise.reject(new Error('Runner disconnected'));
        if (this.channels(owner) >= Math.floor(MAX_CHANNELS / 2)) return Promise.reject(new Error('Runner busy'));
        const id = randomUUID();
        const bodyBytes = Buffer.from(payloadJson, 'utf8');
        return new Promise<ApplicationReadResponse>((resolve, reject) => {
            const cancel = (error: unknown): void => {
                this.failApplication(id, error);
                void owner.send({ type: 'http-cancel', id }).catch(() => {});
            };
            const timer = setTimeout(() => cancel(new Error('Catalog prewarm timeout')), 25_000);
            timer.unref();
            this.application.set(id, { owner, machineId, maxBytes, chunks: [], bytes: 0, resolve, reject, timer, cleanup: () => {} });
            void (async () => {
                if (!this.application.has(id)) return;
                await owner.send({
                    type: 'http-open',
                    id,
                    method: 'POST',
                    path,
                    headers: [['accept', 'application/json'], ['content-type', 'application/json']],
                });
                if (this.application.has(id) && bodyBytes.byteLength > 0) {
                    await owner.sendData(id, 'request', bodyBytes);
                }
                if (this.application.has(id)) await owner.send({ type: 'http-end', id, lane: 'request' });
            })().catch(error => cancel(error));
        });
    }

    private warmRunnerCatalog(machineId: string, owner: WebTransport): Promise<void> {
        const existing = this.remoteCatalogCache.get(machineId);
        if (existing?.revalidating) return existing.revalidating;
        const generation = this.remoteCatalogGeneration.get(machineId) ?? 0;
        const work = Promise.resolve().then(async () => {
            try {
                const reqJson = JSON.stringify({
                    type: 'client-request',
                    rpcId: `hub-warm-${randomUUID()}`,
                    method: 'hhpi/catalog',
                    payload: { args: {} },
                });
                const res = await this.fetchInternalRunnerPostJson(machineId, owner, '/api/hhpi/catalog', reqJson, PLUGIN_CACHE_MAX_ENTRY_BYTES);
                if (res.status === 200 && this.runners.get(machineId)?.tunnel === owner) {
                    this.storeRemoteCatalogFromEnvelope(machineId, generation, Buffer.from(res.body));
                }
            } catch { /* Background SWR refresh never disrupts active channels. */ }
            finally {
                const cur = this.remoteCatalogCache.get(machineId);
                if (cur?.revalidating === work) delete cur.revalidating;
            }
        });
        if (existing) existing.revalidating = work;
        return work;
    }

    private readonly openingBootstraps = new WeakMap<WebTransport, Promise<Buffer | undefined>>();

    /** Overlap the existing Runner bootstrap GET with the browser loading the
     * shell. No history, sessions or new connections are opened by this hint. */
    prepareWorkspace(): void {
        if (!this.options.prewarmRunner || this.closed) return;
        for (const [id, { tunnel }] of this.runners) {
            if (!tunnel.isOpen || (this.retryAfter.get(tunnel) ?? 0) > Date.now()) continue;
            void this.prepareBootstrap(id, tunnel);
        }
    }

    private prepareBootstrap(id: string, owner: WebTransport): Promise<Buffer | undefined> {
        const pending = this.openingBootstraps.get(owner);
        if (pending) return pending;
        const work = this.warmArtifact(id, owner, BOOTSTRAP_PATH, false, 15_000)
            .catch(() => undefined).finally(() => this.openingBootstraps.delete(owner));
        this.openingBootstraps.set(owner, work);
        return work;
    }

    private async warmArtifact(machineId: string, owner: WebTransport, path: string, immutable: boolean, ttlMs?: number): Promise<Buffer | undefined> {
        const cacheKey = `${machineId}:${path}`;
        const existing = this.pluginCache.get(cacheKey);
        if (existing && (existing.expiresAt === undefined || existing.expiresAt > Date.now())) return existing.body;
        const res = await this.fetchInternalRunnerGet(machineId, owner, path, PLUGIN_CACHE_MAX_ENTRY_BYTES);
        if (this.closed || this.runners.get(machineId)?.tunnel !== owner) return undefined;
        if (res.status !== 200 || !res.headers || res.headers.some(([n]) => n.toLowerCase() === 'content-encoding')) return undefined;
        const filtered = filterHeaders(res.headers, 'response').filter(([n]) => !['content-length', ...(immutable ? ['cache-control'] : [])].includes(n.toLowerCase()));
        if (immutable) filtered.push(['cache-control', 'private, max-age=31536000, immutable']);
        const body = Buffer.from(res.body);
        this.storeCacheEntry(cacheKey, filtered.flat(), body, ttlMs !== undefined ? Date.now() + ttlMs : undefined);
        return body;
    }

    private async warmRunner(machineId: string, owner: WebTransport): Promise<void> {
        try {
            const [bootBytes] = await Promise.all([
                this.prepareBootstrap(machineId, owner),
                this.warmArtifact(machineId, owner, '/open-in-app/apps', false, 180_000).catch(() => undefined),
                this.warmRunnerCatalog(machineId, owner),
            ]);
            if (!bootBytes || this.runners.get(machineId)?.tunnel !== owner) return;
            const parsed = JSON.parse(bootBytes.toString('utf8')) as { graph?: { batches?: Array<{ url?: string }> } };
            const urls = (parsed.graph?.batches ?? [])
                .map(row => typeof row?.url === 'string' ? (row.url.startsWith('/') ? row.url : `/${row.url}`) : '')
                .filter(u => u.startsWith('/plugins/') && !u.startsWith('/plugins/events') && /[?&]rev=[0-9a-f]{8,}\b/i.test(u));
            const unique = [...new Set(urls)];
            const concurrency = this.runners.get(machineId)?.remote === true ? 1 : 2;
            let idx = 0;
            await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
                while (idx < unique.length && this.runners.get(machineId)?.tunnel === owner && !this.closed) {
                    if ([...this.http.values()].some(channel => channel.owner === owner)) {
                        await delay(150);
                        continue;
                    }
                    const target = unique[idx++]!;
                    await this.warmArtifact(machineId, owner, target, true).catch(() => {});
                }
            }));
        } catch { /* Best-effort background prewarm never disturbs the Runner. */ }
    }

    private async proxyHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let url: URL;
        try { url = new URL(request.url ?? '/', 'http://hub.local'); }
        catch { response.writeHead(400); response.end(); return; }
        const relative = url.pathname.slice(MACHINE_PREFIX.length + 1);
        const slash = relative.indexOf('/');
        let id: string;
        try { id = decodeURIComponent(slash < 0 ? relative : relative.slice(0, slash)); }
        catch { response.writeHead(400); response.end(); return; }
        let path: string;
        try { path = validateUpstreamPath(`${slash < 0 ? '/' : relative.slice(slash)}${url.search}`); }
        catch { response.writeHead(400); response.end(); return; }
        const state = this.runners.get(id);
        if (!state) { response.writeHead(this.paired.has(id) || this.remoteHosts.has(id) ? 503 : 404, { 'cache-control': 'no-store' }); response.end('Runner is offline'); return; }
        const isGetter = (request.method ?? 'GET') === 'GET';
        const cacheImmutable = isGetter && path.startsWith('/plugins/') && !path.startsWith('/plugins/events') && /[?&]rev=[0-9a-f]{8,}\b/i.test(path);
        const cacheTtlMs = !cacheImmutable && isGetter ? (path === '/open-in-app/apps' ? 180_000 : this.options.prewarmRunner && path === '/hapi-dsh/bootstrap' ? 15_000 : 0) : 0;
        const cacheable = cacheImmutable || cacheTtlMs > 0;
        const cacheKey = cacheable ? `${id}:${path}` : undefined;
        if (cacheKey) {
            const opening = path === BOOTSTRAP_PATH && this.openingBootstraps.get(state.tunnel);
            if (opening) {
                await opening;
                if (response.destroyed || response.writableEnded) return;
                if (this.closed || !state.tunnel.isOpen || this.runners.get(id)?.tunnel !== state.tunnel) {
                    response.writeHead(503, { 'cache-control': 'no-store' }); response.end(); return;
                }
            }
            const hit = this.pluginCache.get(cacheKey);
            if (hit && (hit.expiresAt === undefined || hit.expiresAt > Date.now())) {
                this.pluginCache.delete(cacheKey); this.pluginCache.set(cacheKey, hit);
                response.writeHead(200, hit.headers);
                response.end(hit.body);
                return;
            }
            if (hit) { this.pluginCacheBytes -= hit.body.length; this.pluginCache.delete(cacheKey); }
        }
        if (this.channels(state.tunnel) >= MAX_CHANNELS) { response.writeHead(429); response.end(); return; }
        if ((this.retryAfter.get(state.tunnel) ?? 0) > Date.now()) {
            response.writeHead(503, { 'cache-control': 'no-store' }); response.end('Runner temporarily unavailable'); return;
        }
        const rpcPath = path.split('?', 1)[0]!;
        const isPost = (request.method ?? 'GET') === 'POST';
        const isCatalogMutating = isPost && (
            rpcPath === '/api/hhpi/create' || rpcPath === '/api/hhpi/operate'
            || rpcPath === '/api/hhpi/nativeCall' || rpcPath === '/api/hhpi/nativeReply'
        );
        if (isCatalogMutating) this.bumpCatalogGeneration(id);
        let preReadRequestBody: Buffer | undefined;
        let pendingReadCapture: HttpChannel['readCapture'] | undefined;
        if (this.options.prewarmRunner && isPost && (rpcPath === '/api/hhpi/catalog' || rpcPath === '/api/hhpi/catalogDelta' || rpcPath === '/api/hhpi/read')) {
            const reqChunks: Buffer[] = [];
            let reqBytes = 0;
            let tooLarge = false;
            try {
                for await (const raw of request) {
                    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                    reqBytes += chunk.byteLength;
                    if (reqBytes > 16 * 1024) { tooLarge = true; reqChunks.push(chunk); break; }
                    reqChunks.push(chunk);
                }
            } catch {
                if (!response.destroyed && !response.writableEnded) {
                    response.writeHead(400); response.end();
                }
                return;
            }
            if (tooLarge) {
                response.writeHead(413); response.end(); return;
            }
            preReadRequestBody = Buffer.concat(reqChunks, reqBytes);
            try {
                const parsedReq = JSON.parse(preReadRequestBody.toString('utf8')) as {
                    type?: unknown;
                    rpcId?: unknown;
                    payload?: { args?: { request?: Record<string, unknown> } };
                };
                if (parsedReq?.type === 'client-request' && typeof parsedReq.rpcId === 'string') {
                    const currentGen = this.remoteCatalogGeneration.get(id) ?? 0;
                    if (rpcPath === '/api/hhpi/catalog') {
                        const cached = this.remoteCatalogCache.get(id);
                        if (cached && cached.generation === currentGen) {
                            const out = `{"type":"server-response","rpcId":${JSON.stringify(parsedReq.rpcId)},"result":{"ok":true,"value":${cached.valueJson}}}`;
                            response.setHeader('Server-Timing', 'proxy;dur=0.1, cache;dur=0.1;desc="hub-swr"');
                            response.setHeader('Timing-Allow-Origin', '*');
                            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                            response.end(out);
                            if (Date.now() - cached.fetchedAt > 3_000) void this.warmRunnerCatalog(id, state.tunnel);
                            return;
                        }
                    } else if (rpcPath === '/api/hhpi/catalogDelta') {
                        const cached = this.remoteCatalogCache.get(id);
                        const reqArg = parsedReq.payload?.args?.request;
                        if (cached && cached.generation === currentGen && cached.revision !== undefined && cached.sourcesJson
                            && typeof reqArg?.sinceRevision === 'number' && reqArg.sinceRevision === cached.revision) {
                            const out = `{"type":"server-response","rpcId":${JSON.stringify(parsedReq.rpcId)},"result":{"ok":true,"value":{"protocol":1,"legacyHapi":false,"revision":${cached.revision},"reset":false,"upserted":[],"removedIds":[],"sources":${cached.sourcesJson}}}}`;
                            response.setHeader('Server-Timing', 'proxy;dur=0.1, cache;dur=0.1;desc="hub-delta-swr"');
                            response.setHeader('Timing-Allow-Origin', '*');
                            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                            response.end(out);
                            if (Date.now() - cached.fetchedAt > 3_000) void this.warmRunnerCatalog(id, state.tunnel);
                            return;
                        }
                    } else if (rpcPath === '/api/hhpi/read') {
                        const reqArg = parsedReq.payload?.args?.request;
                        const sessionId = typeof reqArg?.sessionId === 'string' ? reqArg.sessionId : undefined;
                        const isLatestTail = sessionId !== undefined
                            && reqArg?.before === undefined && reqArg?.after === undefined
                            && reqArg?.around === undefined && reqArg?.epoch === undefined;
                        if (isLatestTail) {
                            const limitNum = typeof reqArg?.limit === 'number' ? reqArg.limit : undefined;
                            const limitKey = limitNum !== undefined ? String(limitNum) : '';
                            const hit = this.remoteReadCache.get(`${id}\0${sessionId}\0${limitKey}`);
                            if (hit && hit.generation === currentGen) {
                                const out = `{"type":"server-response","rpcId":${JSON.stringify(parsedReq.rpcId)},"result":{"ok":true,"value":${hit.valueJson}}}`;
                                response.setHeader('Server-Timing', 'proxy;dur=0.1, cache;dur=0.1;desc="hub-read-swr"');
                                response.setHeader('Timing-Allow-Origin', '*');
                                response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                                response.end(out);
                                if (limitNum !== undefined && Date.now() - hit.fetchedAt > 5_000) {
                                    void this.warmOneRemoteRead(id, state.tunnel, currentGen, sessionId, limitNum);
                                }
                                return;
                            }
                            pendingReadCapture = { machineId: id, sessionId, limitKey, generation: currentGen, chunks: [], bytes: 0 };
                        }
                    }
                }
            } catch { /* Fall through to live tunnel forwarding using preReadRequestBody. */ }
        }
        let releaseLowPriority: (() => void) | undefined;
        if (isPost && LOW_PRIORITY_RPC_PATHS.has(rpcPath)) {
            releaseLowPriority = await this.acquireLowPrioritySlot(state.tunnel, response);
            if (!releaseLowPriority) {
                if (!response.destroyed && !response.writableEnded) {
                    response.writeHead(503, { 'cache-control': 'no-store' });
                    response.end('Runner is offline');
                }
                return;
            }
        }
        const readTimeout = boundedRpc.get(rpcPath);
        const perRpcTimeout = readTimeout !== undefined && rpcPath !== '/api/hhpi/catalog' && rpcPath !== '/api/hhpi/catalogDelta';
        const channelId = randomUUID();
        response.on('error', () => {});
        const catalogCapture = this.options.prewarmRunner && isPost && rpcPath === '/api/hhpi/catalog'
            ? { machineId: id, generation: this.remoteCatalogGeneration.get(id) ?? 0, chunks: [] as Buffer[], bytes: 0 }
            : undefined;
        const channel: HttpChannel = { owner: state.tunnel, request, response, writer: new ResponseWriter(response), done: false,
            startedAt: performance.now(),
            absoluteDeadline: readTimeout !== undefined && this.options.httpIdleTimeoutMs === undefined,
            perRpcTimeout,
            ...(releaseLowPriority ? { releaseLowPriority } : {}),
            ...(catalogCapture ? { catalogCapture } : {}),
            ...(pendingReadCapture ? { readCapture: pendingReadCapture } : {}),
            ...(cacheKey ? { cacheKey, cacheImmutable, ...(cacheTtlMs > 0 ? { cacheExpiresAt: Date.now() + cacheTtlMs } : {}), cacheChunks: [], cacheBytes: 0 } : {}),
            timer: setTimeout(() => {
            this.failHttp(channelId, 504);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        }, this.options.httpIdleTimeoutMs ?? readTimeout ?? 300_000) };
        channel.timer.unref();
        this.http.set(channelId, channel);
        response.once('close', () => {
            if (channel.done) return;
            this.removeHttp(channelId);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        });
        try {
            const baseHeaders = cacheKey
                ? rawHeaders(request).filter(([name]) => !['accept-encoding', 'if-none-match', 'if-modified-since'].includes(name.toLowerCase()))
                : rawHeaders(request);
            const hasTp = baseHeaders.some(([name]) => name.toLowerCase() === 'traceparent');
            const upstreamHeaders: WireHeaders = hasTp
                ? baseHeaders
                : [...baseHeaders, ['traceparent', currentTraceparent() ?? formatTraceparent(randomBytes(16).toString('hex'), randomBytes(8).toString('hex'))]];
            await state.tunnel.send({ type: 'http-open', id: channelId, method: request.method ?? 'GET', path, headers: upstreamHeaders });
            const sendWindow = state.tunnel instanceof Tunnel ? state.tunnel.createDataWindow() : undefined;
            if (preReadRequestBody !== undefined) {
                for (let at = 0; at < preReadRequestBody.byteLength; at += CHUNK_BYTES) {
                    if (channel.done) return;
                    const slice = preReadRequestBody.subarray(at, at + CHUNK_BYTES);
                    if (sendWindow) await sendWindow.push(channelId, 'request', slice);
                    else await state.tunnel.sendData(channelId, 'request', slice);
                }
            } else {
                for await (const raw of request) {
                    if (channel.done) return;
                    if (!channel.absoluteDeadline) channel.timer.refresh();
                    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                    for (let at = 0; at < data.byteLength; at += CHUNK_BYTES) {
                        if (channel.done) return;
                        const slice = data.subarray(at, at + CHUNK_BYTES);
                        if (sendWindow) await sendWindow.push(channelId, 'request', slice);
                        else await state.tunnel.sendData(channelId, 'request', slice);
                    }
                }
            }
            if (sendWindow && !channel.done) await sendWindow.flush();
            if (!channel.done) await state.tunnel.send({ type: 'http-end', id: channelId, lane: 'request' });
            if (isCatalogMutating) this.bumpCatalogGeneration(id);
        } catch {
            if (channel.done || request.destroyed || response.destroyed) this.removeHttp(channelId);
            else this.failHttp(channelId, 502);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        }
    }

    private admitBrowserSocket(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        let url: URL;
        try { url = new URL(request.url ?? '/', 'http://hub.local'); }
        catch { rejectUpgrade(socket, 400); return; }
        const machineId = url.searchParams.get('machine');
        let path: string;
        try { path = validateUpstreamPath(url.searchParams.get('path')); }
        catch { rejectUpgrade(socket, 400); return; }
        const state = machineId ? this.runners.get(machineId) : undefined;
        if (!state) { rejectUpgrade(socket, 503); return; }
        if (this.channels(state.tunnel) >= MAX_CHANNELS) { rejectUpgrade(socket, 429); return; }
        const offered = request.headers['sec-websocket-protocol'];
        const protocols = typeof offered === 'string' ? offered.split(',').map((part) => part.trim()) : [];
        if (protocols.length > 16 || new Set(protocols).size !== protocols.length
            || protocols.some((protocol) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(protocol))) { rejectUpgrade(socket, 400); return; }
        // Complete the browser handshake only after the real plugin has selected its subprotocol.
        const id = randomUUID();
        const channel: SocketChannel = { owner: state.tunnel, request, stream: socket, head, protocols, queue: Promise.resolve() };
        this.sockets.set(id, channel);
        socket.pause();
        channel.pendingClose = () => {
            this.removeSocket(id);
            void state.tunnel.send({ type: 'ws-close', id, code: 1001, reason: 'Browser disconnected' }).catch(() => {});
        };
        socket.once('close', channel.pendingClose);
        socket.once('error', channel.pendingClose);
        channel.timer = setTimeout(() => {
            this.failSocket(id, 504);
            void state.tunnel.send({ type: 'ws-close', id, code: 1011, reason: 'DSH handshake timed out' }).catch(() => {});
        }, 20_000);
        channel.timer.unref();
        void state.tunnel.send({ type: 'ws-open', id, path, protocols }).catch(() => this.failSocket(id, 502));
    }

    private activateSocket(id: string, channel: SocketChannel, protocol: string): void {
        if (channel.socket || protocol && !channel.protocols.includes(protocol)) { channel.owner.close(1002); return; }
        if (channel.stream.destroyed) { this.removeSocket(id); return; }
        this.selectedProtocols.set(channel.request, protocol);
        try {
            this.browserServer.handleUpgrade(channel.request, channel.stream, channel.head, (browser) => {
                this.detachPendingSocket(channel);
                channel.socket = browser;
                channel.stopPing = keepSocketAlive(browser);
                browser.on('error', () => browser.terminate());
                browser.on('message', (data, binary) => {
                    browser.pause();
                    channel.queue = channel.queue.then(() => channel.owner.sendData(id, 'socket', bytes(data), binary)).then(() => {
                        if (browser.readyState === WebSocket.OPEN) browser.resume();
                    }).catch(() => browser.close(1011, 'Runner transport unavailable'));
                });
                browser.once('close', (code, reason) => {
                    this.removeSocket(id);
                    void channel.queue.then(() => channel.owner.send({ type: 'ws-close', id, code: safeSocketClose(code), reason: reason.toString('utf8') })).catch(() => {});
                });
                browser.resume();
            });
        } catch {
            this.failSocket(id, 502);
            void channel.owner.send({ type: 'ws-close', id, code: 1011, reason: 'Browser handshake failed' }).catch(() => {});
        } finally { this.selectedProtocols.delete(channel.request); }
    }

    private detachPendingSocket(channel: SocketChannel): void {
        if (channel.timer) { clearTimeout(channel.timer); delete channel.timer; }
        if (channel.pendingClose) {
            channel.stream.off('close', channel.pendingClose);
            channel.stream.off('error', channel.pendingClose);
            delete channel.pendingClose;
        }
    }

    private removeSocket(id: string): SocketChannel | undefined {
        const channel = this.sockets.get(id);
        if (channel) { channel.stopPing?.(); this.detachPendingSocket(channel); this.sockets.delete(id); }
        return channel;
    }

    private failSocket(id: string, status: number): void {
        const channel = this.removeSocket(id);
        if (!channel) return;
        if (channel.socket) channel.socket.close(1012, 'Runner disconnected');
        else {
            channel.stream.on('error', () => {});
            rejectUpgrade(channel.stream, status);
            channel.stream.resume();
        }
    }

    private async handleRunnerFrame(owner: WebTransport, frame: FederationFrame): Promise<void> {
        if (!('id' in frame) || !validIdentifier(frame.id)) { owner.close(1002); return; }
        const http = this.http.get(frame.id);
        const application = this.application.get(frame.id);
        const socket = this.sockets.get(frame.id);
        if (http && http.owner !== owner || application && application.owner !== owner || socket && socket.owner !== owner) { owner.close(1008); return; }
        if (application) {
            try {
                if (this.applicationOwner(application.machineId).tunnel !== owner) throw new Error('The source Runner connection was replaced.');
                if (frame.type === 'http-head') {
                    if (application.status !== undefined) throw new Error('The source application sent duplicate response headers.');
                    application.status = frame.status;
                    application.headers = frame.headers;
                } else if (frame.type === 'data' && frame.lane === 'response') {
                    if (application.status === undefined) throw new Error('The source application sent bytes before response headers.');
                    const limit = application.maxBytes ?? APPLICATION_MAX_BYTES;
                    if (application.bytes + frame.data.byteLength > limit) throw new Error('The source application response exceeded 1 MiB.');
                    application.bytes += frame.data.byteLength; application.chunks.push(frame.data);
                } else if (frame.type === 'http-end' && frame.lane === 'response') {
                    if (application.status === undefined) throw new Error('The source application ended without response headers.');
                    const channel = this.removeApplication(frame.id)!;
                    channel.resolve({ status: application.status, ...(application.headers ? { headers: application.headers } : {}), body: new Uint8Array(Buffer.concat(application.chunks, application.bytes)) });
                } else if (frame.type === 'http-error') throw new Error(`The source application request failed (${frame.code}).`);
                else throw new Error('Unexpected source application response frame.');
            } catch (error) {
                this.failApplication(frame.id, error);
                void owner.send({ type: 'http-cancel', id: frame.id }).catch(() => {});
            }
            return;
        }
        if (frame.type === 'http-head' && http) {
            if (http.response.headersSent) {
                this.failHttp(frame.id, 502);
                void owner.send({ type: 'http-cancel', id: frame.id }).catch(() => {});
                return;
            }
            if ([502, 503].includes(frame.status) || (frame.status === 504 && !http.perRpcTimeout)) this.retryAfter.set(owner, Date.now() + 3_000);
            else if (frame.status < 500) this.retryAfter.delete(owner);
            if (frame.status === 404 && http.request.method === 'GET') {
                const pathname = new URL(http.request.url!, 'http://hub.local').pathname;
                const svg = appBadge(pathname.slice(pathname.indexOf('/', MACHINE_PREFIX.length + 1)));
                if (svg) {
                    this.removeHttp(frame.id);
                    serveBadge(http.response, svg);
                    void owner.send({ type: 'http-cancel', id: frame.id }).catch(() => {});
                    return;
                }
            }
            if (!http.absoluteDeadline) http.timer.refresh();
            const upstreamServerTimings: string[] = [];
            const headers = filterHeaders(frame.headers, 'response').flatMap(([name, value]): Array<[string, string]> => {
                const lower = name.toLowerCase();
                if (lower === 'server-timing') {
                    upstreamServerTimings.push(value);
                    return [];
                }
                if (lower === 'timing-allow-origin') return [];
                if (lower === 'location' && value.startsWith('/') && !value.startsWith('//')) {
                    const machineId = [...this.runners].find(([, state]) => state.tunnel === owner)?.[0];
                    return [[name, `${MACHINE_PREFIX}/${encodeURIComponent(machineId ?? '')}${value}`]];
                }
                return [[name, value]];
            });
            const headElapsedMs = Math.max(0, performance.now() - http.startedAt);
            const remoteParsed = upstreamServerTimings.length ? parseServerTiming(upstreamServerTimings) : {};
            const remoteTotalMs = remoteParsed.totalMs ?? ((remoteParsed.lagMs ?? 0) + (remoteParsed.cpuMs ?? 0) + (remoteParsed.dbMs ?? 0) + (remoteParsed.rpcMs ?? 0));
            const proxyDurMs = Math.round(Math.max(0, headElapsedMs - remoteTotalMs) * 100) / 100;
            const mergedServerTiming = [`proxy;dur=${proxyDurMs}`, ...upstreamServerTimings].join(', ');
            http.response.setHeader('Server-Timing', mergedServerTiming);
            http.response.setHeader('Timing-Allow-Origin', '*');
            if (http.catalogCapture) {
                if (frame.status === 200 && !headers.some(([n]) => n.toLowerCase() === 'content-encoding')) {
                    http.catalogCapture.status = 200;
                } else {
                    delete http.catalogCapture;
                }
            }
            if (http.readCapture) {
                if (frame.status === 200 && !headers.some(([n]) => n.toLowerCase() === 'content-encoding')) {
                    http.readCapture.status = 200;
                } else {
                    delete http.readCapture;
                }
            }
            if (http.cacheKey && frame.status === 200 && !headers.some(([n]) => n.toLowerCase() === 'content-encoding')) {
                const cachedHeaders: Array<[string, string]> = http.cacheImmutable
                    ? [...headers.filter(([n]) => !['content-length', 'cache-control'].includes(n.toLowerCase())), ['cache-control', 'private, max-age=31536000, immutable']]
                    : headers.filter(([n]) => n.toLowerCase() !== 'content-length');
                http.cacheStatus = 200;
                http.cacheHeaders = cachedHeaders.flat();
                http.response.writeHead(frame.status, http.cacheHeaders);
            } else {
                delete http.cacheKey;
                http.response.writeHead(frame.status, headers.flat());
            }
        } else if (frame.type === 'data' && frame.lane === 'response' && http) {
            if (!http.absoluteDeadline) http.timer.refresh();
            if (!http.response.headersSent) throw new Error('Runner sent body before response headers');
            const chunk = frame.data;
            if (http.catalogCapture?.status === 200) {
                const nextBytes = http.catalogCapture.bytes + chunk.length;
                if (nextBytes <= PLUGIN_CACHE_MAX_ENTRY_BYTES) {
                    http.catalogCapture.chunks.push(chunk);
                    http.catalogCapture.bytes = nextBytes;
                } else {
                    delete http.catalogCapture;
                }
            }
            if (http.readCapture?.status === 200) {
                const nextBytes = http.readCapture.bytes + chunk.length;
                if (nextBytes <= PLUGIN_CACHE_MAX_ENTRY_BYTES) {
                    http.readCapture.chunks.push(chunk);
                    http.readCapture.bytes = nextBytes;
                } else {
                    delete http.readCapture;
                }
            }
            if (http.cacheKey && http.cacheChunks) {
                const nextBytes = (http.cacheBytes ?? 0) + chunk.length;
                if (nextBytes <= PLUGIN_CACHE_MAX_ENTRY_BYTES) { http.cacheChunks.push(chunk); http.cacheBytes = nextBytes; }
                else { delete http.cacheKey; delete http.cacheChunks; }
            }
            await http.writer.write(chunk);
        } else if (frame.type === 'http-end' && frame.lane === 'response' && http) {
            if (http.catalogCapture?.status === 200) {
                const body = Buffer.concat(http.catalogCapture.chunks, http.catalogCapture.bytes);
                this.storeRemoteCatalogFromEnvelope(http.catalogCapture.machineId, http.catalogCapture.generation, body);
            }
            if (http.readCapture?.status === 200) {
                const body = Buffer.concat(http.readCapture.chunks, http.readCapture.bytes);
                this.storeRemoteReadFromEnvelope(
                    http.readCapture.machineId,
                    http.readCapture.sessionId,
                    http.readCapture.limitKey,
                    http.readCapture.generation,
                    body,
                );
            }
            if (http.cacheKey && http.cacheStatus === 200 && http.cacheHeaders && http.cacheChunks) {
                const body = Buffer.concat(http.cacheChunks, http.cacheBytes ?? 0);
                this.storeCacheEntry(http.cacheKey, http.cacheHeaders, body, http.cacheExpiresAt);
            }
            this.removeHttp(frame.id);
            http.response.end();
        } else if (frame.type === 'http-error' && http) {
            this.failHttp(frame.id, frame.code === 'limit-exceeded' ? 413 : 502);
        } else if (frame.type === 'ws-ready' && socket) {
            this.activateSocket(frame.id, socket, frame.protocol);
        } else if (frame.type === 'data' && frame.lane === 'socket' && socket) {
            await deliverSocketData(socket.socket, frame);
        } else if (frame.type === 'ws-close' && socket) {
            if (socket.socket) socket.socket.close(safeSocketClose(frame.code), frame.reason);
            else this.failSocket(frame.id, 502);
        }
        // Late data for a cancelled channel is acknowledged and discarded; it is never replayed.
    }

    private removeHttp(id: string): HttpChannel | undefined {
        const channel = this.http.get(id);
        if (channel) { channel.done = true; channel.releaseLowPriority?.(); channel.writer.dispose(); clearTimeout(channel.timer); this.http.delete(id); }
        return channel;
    }

    private removeApplication(id: string): ApplicationChannel | undefined {
        const channel = this.application.get(id);
        if (channel) { clearTimeout(channel.timer); channel.cleanup(); this.application.delete(id); }
        return channel;
    }
    private failApplication(id: string, error: unknown): void { this.removeApplication(id)?.reject(error); }

    private failHttp(id: string, status: number): void {
        const channel = this.removeHttp(id);
        if (!channel) return;
        if (([502, 503].includes(status) || (status === 504 && !channel.perRpcTimeout)) && !channel.response.headersSent) this.retryAfter.set(channel.owner, Date.now() + 3_000);
        if (channel.response.headersSent) channel.response.destroy();
        else { channel.response.writeHead(status, { 'cache-control': 'no-store' }); channel.response.end('Runner request was interrupted; delivery was not retried'); }
    }

    private endChannels(owner: WebTransport, disconnectedMachineId?: string): void {
        if (disconnectedMachineId !== undefined) this.bumpCatalogGeneration(disconnectedMachineId);
        for (const [machineId, state] of this.runners) {
            if (state.tunnel === owner && machineId !== disconnectedMachineId) this.bumpCatalogGeneration(machineId);
        }
        for (const [id, channel] of this.http) if (channel.owner === owner) this.failHttp(id, 502);
        for (const [id, channel] of this.application) if (channel.owner === owner) this.failApplication(id, new Error('The source Runner disconnected. The original attention cursor is retained.'));
        for (const [id, channel] of this.sockets) if (channel.owner === owner) this.failSocket(id, 502);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.remoteLifetime.abort();
        this.remoteCatalogCache.clear();
        this.remoteReadCache.clear();
        for (const id of this.application.keys()) this.failApplication(id, new Error('The source federation closed.'));
        this.watcher?.close();
        if (this.refreshTimer) clearInterval(this.refreshTimer);
        for (const dispose of this.disposers.reverse()) dispose();
        for (const state of this.runners.values()) state.tunnel.close(1001);
        for (const ws of [...this.runnerServer.clients, ...this.browserServer.clients]) ws.terminate();
        this.listeners.clear();
        await Promise.all([this.runnerServer, this.browserServer].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
}
