import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectWeb, type WebLink } from '@dsh-remote/native-runtime/web/client';
import type { WebTransport } from '@dsh-remote/native-runtime/web/source';
import type { RemoteCarrierConfig } from '../shared/remote-carrier.ts';
import { watch, type FSWatcher } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { DSH_VERSION } from '../cli/config.ts';
import { CHUNK_BYTES, MACHINE_PREFIX, MACHINES_PATH, MAX_CHANNELS, MAX_FRAME_BYTES, MAX_SOCKET_BYTES, RUNNER_PATH, SOCKET_PATH,
    filterHeaders, safeSocketClose, validateUpstreamPath, validIdentifier, type FederatedMachine, type FederationFrame, type WireHeaders } from '../runner/protocol.ts';
import { bytes, deliverSocketData, Tunnel } from '../runner/tunnel.ts';
import { identityMatches, runtimeIdentity, RUNTIME_PROTOCOL, type RuntimeIdentityV1 } from '../runner/identity.ts';
import { matchesPairingToken, readPairingStore, type PairedMachine } from './federation-credentials.ts';

export type { FederatedMachine } from '../runner/protocol.ts';
export interface FederationMount {
    webServer: {
        register(route: { kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void;
        registerUpgrade(route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }): () => void;
    };
    authorize(req: IncomingMessage): number | undefined;
}

interface RunnerState { machine: FederatedMachine; tunnel: WebTransport; credentialHash: string; remote?: true }
interface CachedPluginArtifact { headers: string[]; body: Buffer; expiresAt?: number }
interface HttpChannel {
    owner: WebTransport; request: IncomingMessage; response: ServerResponse; writer: ResponseWriter; timer: ReturnType<typeof setTimeout>; done: boolean;
    cacheKey?: string; cacheImmutable?: boolean; cacheExpiresAt?: number; cacheStatus?: number; cacheHeaders?: string[]; cacheChunks?: Buffer[]; cacheBytes?: number;
}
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
    private readonly runners = new Map<string, RunnerState>();
    private readonly previous = new Map<string, FederatedMachine>();
    private readonly http = new Map<string, HttpChannel>();
    private readonly pluginCache = new Map<string, CachedPluginArtifact>();
    private pluginCacheBytes = 0;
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
    private readonly remoteHosts = new Set<string>();
    private readonly remoteLifetime = new AbortController();

    constructor(private readonly options: { credentialsFile: string; httpIdleTimeoutMs?: number; applicationTimeoutMs?: number; identity?: RuntimeIdentityV1; prewarmRunner?: boolean }) {
        this.identity = options.identity ?? runtimeIdentity({ dshVersion: DSH_VERSION });
    }

    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    private changed(): void { for (const listener of this.listeners) { try { listener(); } catch { /* observers cannot break transport cleanup */ } } }

    listMachines(): FederatedMachine[] {
        return [...new Set([...this.paired.keys(), ...this.remoteHosts])].map(id => {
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
        this.disposers.push(webServer.registerUpgrade({ path: RUNNER_PATH, handler: (req, socket, head) => this.admitRunner(req, socket, head) }));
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
        await this.refreshCredentials();
        const url = new URL(request.url ?? '/', 'http://hub.local');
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
                    clearTimeout(timeout);
                    const machine: FederatedMachine = { id: paired.id, name: paired.name, online: true, dshVersion: frame.dshVersion,
                        generation: frame.generation, connectedAt: Date.now(), baseUrl: `${MACHINE_PREFIX}/${encodeURIComponent(paired.id)}/`,
                        socketUrl: `${SOCKET_PATH}?machine=${encodeURIComponent(paired.id)}` };
                    this.runners.set(paired.id, { machine, tunnel, credentialHash: paired.tokenHash });
                    await tunnel.send({ type: 'welcome', protocol: RUNTIME_PROTOCOL, identity: this.identity });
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
                    this.changed();
                }
                this.endChannels(tunnel);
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
        for (const binding of bindings) {
            if (this.remoteHosts.has(binding.hostId)) throw new Error('Remote Host is already bound');
            this.remoteHosts.add(binding.hostId);
            this.runners.get(binding.hostId)?.tunnel.close();
            void (async () => {
                let failures = 0;
                while (!signal.aborted) {
                    let transport: Awaited<ReturnType<typeof connectWeb>> | undefined;
                    let ended!: () => void;
                    const disconnected = new Promise<void>(resolve => { ended = resolve; });
                    try {
                        await client.authorizeThroughHost();
                        const link = await client.webForHost(binding.deviceId, binding.identityKey, signal);
                        transport = await connectWeb(link, { signal,
                            validateIdentity: identity => identityMatches(identity as RuntimeIdentityV1, this.identity),
                            receive: frame => { if (transport) return this.handleRunnerFrame(transport, frame); },
                            ended: () => {
                                const current = this.runners.get(binding.hostId);
                                if (transport && current?.tunnel === transport) {
                                    this.runners.delete(binding.hostId);
                                    this.previous.set(binding.hostId, { ...current.machine, online: false, disconnectedAt: Date.now() });
                                    this.endChannels(transport); this.changed();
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

    private evictTransientCache(machineId: string): void {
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

    private async warmRunner(machineId: string, owner: WebTransport): Promise<void> {
        try {
            const warmOne = async (path: string, immutable: boolean, ttlMs?: number): Promise<Buffer | undefined> => {
                const cacheKey = `${machineId}:${path}`;
                const existing = this.pluginCache.get(cacheKey);
                if (existing && (existing.expiresAt === undefined || existing.expiresAt > Date.now())) return existing.body;
                const res = await this.fetchInternalRunnerGet(machineId, owner, path, PLUGIN_CACHE_MAX_ENTRY_BYTES);
                if (res.status !== 200 || !res.headers || res.headers.some(([n]) => n.toLowerCase() === 'content-encoding')) return undefined;
                const filtered = filterHeaders(res.headers, 'response').filter(([n]) => !['content-length', ...(immutable ? ['cache-control'] : [])].includes(n.toLowerCase()));
                if (immutable) filtered.push(['cache-control', 'private, max-age=31536000, immutable']);
                const body = Buffer.from(res.body);
                this.storeCacheEntry(cacheKey, filtered.flat(), body, ttlMs !== undefined ? Date.now() + ttlMs : undefined);
                return body;
            };
            const [bootBytes] = await Promise.all([
                warmOne('/hapi-dsh/bootstrap', false, 15_000).catch(() => undefined),
                warmOne('/open-in-app/apps', false, 180_000).catch(() => undefined),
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
                    await warmOne(target, true).catch(() => {});
                }
            }));
        } catch { /* Best-effort background prewarm never disturbs the Runner. */ }
    }

    private async proxyHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? '/', 'http://hub.local');
        const relative = url.pathname.slice(MACHINE_PREFIX.length + 1);
        const slash = relative.indexOf('/');
        let id: string;
        try { id = decodeURIComponent(slash < 0 ? relative : relative.slice(0, slash)); }
        catch { response.writeHead(400); response.end(); return; }
        const state = this.runners.get(id);
        if (!state) { response.writeHead(this.paired.has(id) || this.remoteHosts.has(id) ? 503 : 404, { 'cache-control': 'no-store' }); response.end('Runner is offline'); return; }
        const path = validateUpstreamPath(`${slash < 0 ? '/' : relative.slice(slash)}${url.search}`);
        const isGetter = (request.method ?? 'GET') === 'GET';
        const cacheImmutable = isGetter && path.startsWith('/plugins/') && !path.startsWith('/plugins/events') && /[?&]rev=[0-9a-f]{8,}\b/i.test(path);
        const cacheTtlMs = !cacheImmutable && isGetter ? (path === '/open-in-app/apps' ? 180_000 : this.options.prewarmRunner && path === '/hapi-dsh/bootstrap' ? 15_000 : 0) : 0;
        const cacheable = cacheImmutable || cacheTtlMs > 0;
        const cacheKey = cacheable ? `${id}:${path}` : undefined;
        if (cacheKey) {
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
        const channelId = randomUUID();
        response.on('error', () => {});
        const channel: HttpChannel = { owner: state.tunnel, request, response, writer: new ResponseWriter(response), done: false,
            ...(cacheKey ? { cacheKey, cacheImmutable, ...(cacheTtlMs > 0 ? { cacheExpiresAt: Date.now() + cacheTtlMs } : {}), cacheChunks: [], cacheBytes: 0 } : {}),
            timer: setTimeout(() => {
            this.failHttp(channelId, 504);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        }, this.options.httpIdleTimeoutMs ?? 300_000) };
        channel.timer.unref();
        this.http.set(channelId, channel);
        response.once('close', () => {
            if (channel.done) return;
            this.removeHttp(channelId);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        });
        try {
            const upstreamHeaders = cacheKey
                ? rawHeaders(request).filter(([name]) => !['accept-encoding', 'if-none-match', 'if-modified-since'].includes(name.toLowerCase()))
                : rawHeaders(request);
            await state.tunnel.send({ type: 'http-open', id: channelId, method: request.method ?? 'GET', path, headers: upstreamHeaders });
            for await (const raw of request) {
                channel.timer.refresh();
                const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                for (let at = 0; at < data.byteLength; at += CHUNK_BYTES) await state.tunnel.sendData(channelId, 'request', data.subarray(at, at + CHUNK_BYTES));
            }
            await state.tunnel.send({ type: 'http-end', id: channelId, lane: 'request' });
        } catch {
            this.failHttp(channelId, 502);
            void state.tunnel.send({ type: 'http-cancel', id: channelId }).catch(() => {});
        }
    }

    private admitBrowserSocket(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        const url = new URL(request.url ?? '/', 'http://hub.local');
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
        if (channel) { this.detachPendingSocket(channel); this.sockets.delete(id); }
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
        if (frame.type === 'http-head' && http && !http.response.headersSent) {
            http.timer.refresh();
            const headers = filterHeaders(frame.headers, 'response').map(([name, value]): [string, string] => {
                if (name.toLowerCase() === 'location' && value.startsWith('/') && !value.startsWith('//')) {
                    const machineId = [...this.runners].find(([, state]) => state.tunnel === owner)?.[0];
                    return [name, `${MACHINE_PREFIX}/${encodeURIComponent(machineId ?? '')}${value}`];
                }
                return [name, value];
            });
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
            http.timer.refresh();
            if (!http.response.headersSent) throw new Error('Runner sent body before response headers');
            const chunk = frame.data;
            if (http.cacheKey && http.cacheChunks) {
                const nextBytes = (http.cacheBytes ?? 0) + chunk.length;
                if (nextBytes <= PLUGIN_CACHE_MAX_ENTRY_BYTES) { http.cacheChunks.push(chunk); http.cacheBytes = nextBytes; }
                else { delete http.cacheKey; delete http.cacheChunks; }
            }
            await http.writer.write(chunk);
        } else if (frame.type === 'http-end' && frame.lane === 'response' && http) {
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
        if (channel) { channel.done = true; channel.writer.dispose(); clearTimeout(channel.timer); this.http.delete(id); }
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
        if (channel.response.headersSent) channel.response.destroy();
        else { channel.response.writeHead(status, { 'cache-control': 'no-store' }); channel.response.end('Runner request was interrupted; delivery was not retried'); }
    }

    private endChannels(owner: WebTransport): void {
        for (const [id, channel] of this.http) if (channel.owner === owner) this.failHttp(id, 502);
        for (const [id, channel] of this.application) if (channel.owner === owner) this.failApplication(id, new Error('The source Runner disconnected. The original attention cursor is retained.'));
        for (const [id, channel] of this.sockets) if (channel.owner === owner) this.failSocket(id, 502);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.remoteLifetime.abort();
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
